import { Buffer } from "node:buffer"
import * as configWriter from "./config-profile-writer"
import { normalizeCredentialId } from "./lookup"
import { CredentialError, WINDOWS_CREDENTIAL_MAX_BYTES, type CredentialKind } from "./types"
import { validateCredentialProfile } from "./validation"
import * as windows from "./windows"
import type { WindowsCredentialPair, WindowsCredentialPairReadResult, WindowsProfilePin } from "./windows"

export type WindowsSplitProvisionResult =
    | { status: "written" }
    | { status: "failed" }
    | { status: "stale" }
    | { status: "legacy-conflict" }
    | { status: "rolled-back" }
    | { status: "partial" }
    | { status: "unknown" }

type PairSnapshot = Exclude<WindowsCredentialPairReadResult, { status: "unavailable" }>
type SplitInput = { metadata: Record<string, string>; pair?: WindowsCredentialPair }

export interface WindowsSplitExpectedRevisions {
    readonly configRevision: string
    readonly nativeStamp: string
}

function snapshotGuard(pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>): {
    pin: WindowsProfilePin
    expected: WindowsSplitExpectedRevisions
} {
    try {
        const own = (value: object, key: string): unknown => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) throw new CredentialError("invalid")
            return descriptor.value
        }
        const sid = own(pin, "sid")
        const authenticationId = own(pin, "authenticationId")
        const configRevision = own(expected, "configRevision")
        const nativeStamp = own(expected, "nativeStamp")
        if (typeof sid !== "string" || /^S-\d+(?:-\d+)+$/.exec(sid)?.[0] !== sid
            || typeof authenticationId !== "string" || /^[0-9A-F]{16}$/.exec(authenticationId)?.[0] !== authenticationId
            || typeof configRevision !== "string" || (configRevision !== "missing"
                && /^[0-9a-f]{64}$/.exec(configRevision)?.[0] !== configRevision)
            || typeof nativeStamp !== "string" || (nativeStamp !== "missing"
                && /^[0-9A-F]{64}$/.exec(nativeStamp)?.[0] !== nativeStamp)) throw new CredentialError("invalid")
        return { pin: { sid, authenticationId }, expected: { configRevision, nativeStamp } }
    } catch {
        throw new CredentialError("invalid")
    }
}

function splitProfile(kind: CredentialKind, profile: unknown): SplitInput {
    const validation = validateCredentialProfile(kind, profile)
    if (validation.status !== "found") throw new CredentialError("incomplete")
    const fields = validation.profile as unknown as Record<string, string>
    const hasUsername = Object.hasOwn(fields, "username")
    const hasPassword = Object.hasOwn(fields, "password")
    const metadata: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(fields)) {
        if (key !== "username" && key !== "password") metadata[key] = value
    }
    if (!hasUsername && !hasPassword) return { metadata }
    const username = hasUsername ? fields.username : undefined
    const password = hasPassword ? fields.password : undefined
    if ((username !== undefined && (!username.isWellFormed() || username.includes("\0") || username.length > 513))
        || (password !== undefined && !password.isWellFormed())) {
        throw new CredentialError("invalid")
    }
    if (password !== undefined && Buffer.byteLength(password, "utf16le") > WINDOWS_CREDENTIAL_MAX_BYTES) throw new CredentialError("too_large")
    return { metadata, pair: {
        ...(username === undefined ? {} : { username }), ...(password === undefined ? {} : { password }),
    } }
}

function samePair(left: PairSnapshot, right: PairSnapshot): boolean {
    return left.status === right.status && (left.status === "missing"
        || (right.status === "found" && left.stamp === right.stamp))
}

function matchesDesired(snapshot: PairSnapshot, pair: WindowsCredentialPair | undefined): boolean {
    return pair === undefined ? snapshot.status === "missing" : snapshot.status === "found"
        && snapshot.pair.username === pair.username && snapshot.pair.password === pair.password
}

async function checkedPin(pin: Readonly<WindowsProfilePin>): Promise<void> {
    const actual = await windows.getWindowsProfilePin(pin.sid)
    if (actual.sid !== pin.sid || actual.authenticationId !== pin.authenticationId) throw new CredentialError("denied")
}

async function readPair(kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>): Promise<PairSnapshot> {
    const result = await windows.readWindowsCredentialPair(kind, id, pin)
    if (result.status === "unavailable") throw new CredentialError("unavailable")
    return result
}

async function readRevision(pin: Readonly<WindowsProfilePin>): Promise<string> {
    await checkedPin(pin)
    const revision = await configWriter.readConfigProfileRevision(pin, "native")
    await checkedPin(pin)
    return revision
}

async function restorePair(
    kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, before: PairSnapshot, written: PairSnapshot,
): Promise<"rolled-back" | "partial" | "unknown"> {
    try {
        await checkedPin(pin)
        const current = await readPair(kind, id, pin)
        if (!samePair(current, written)) return "unknown"
        if (before.status === "found") {
            await windows.writeGuardedWindowsCredentialPair(kind, id, before.pair, pin,
                current.status === "found" ? current.stamp : "missing")
        } else if (current.status === "found") {
            await windows.deleteGuardedWindowsCredentialPair(kind, id, pin, current.stamp)
        }
        const restored = await readPair(kind, id, pin)
        await checkedPin(pin)
        return samePair(restored, before) ? "rolled-back" : "unknown"
    } catch {
        try {
            await checkedPin(pin)
            const current = await readPair(kind, id, pin)
            return samePair(current, written) ? "partial" : "unknown"
        } catch {
            return "unknown"
        }
    }
}

async function provision(
    kind: CredentialKind, id: string, input: SplitInput | undefined,
    guard?: { pin: WindowsProfilePin; expected: WindowsSplitExpectedRevisions },
): Promise<WindowsSplitProvisionResult> {
    let pin: WindowsProfilePin
    let before: PairSnapshot
    let revision: string
    try {
        pin = guard?.pin ?? await windows.getWindowsProfilePin()
        await checkedPin(pin)
        // A v2 pair would shadow a legacy record without modifying it.
        const legacy = await windows.createWindowsRuntimeLegacyProvider(pin).read(kind, id)
        if (legacy.status === "found" || legacy.status === "incomplete") return { status: "legacy-conflict" }
        if (legacy.status !== "missing") return { status: "failed" }
        revision = await readRevision(pin)
        before = await readPair(kind, id, pin)
        await checkedPin(pin)
        if (guard !== undefined && (revision !== guard.expected.configRevision
            || (before.status === "found" ? before.stamp : "missing") !== guard.expected.nativeStamp)) {
            return { status: "stale" }
        }
    } catch {
        return { status: "failed" }
    }

    const desired = input?.pair
    let written = before
    const changed = !matchesDesired(before, desired)
    if (changed) {
        try {
            if (desired === undefined) {
                if (before.status !== "found") return { status: "unknown" }
                await windows.deleteGuardedWindowsCredentialPair(kind, id, pin, before.stamp)
            } else {
                await windows.writeGuardedWindowsCredentialPair(kind, id, desired, pin,
                    before.status === "found" ? before.stamp : "missing")
            }
            written = await readPair(kind, id, pin)
            await checkedPin(pin)
            if (!matchesDesired(written, desired)) return { status: "unknown" }
        } catch {
            return { status: "unknown" }
        }
    }

    let configResult: configWriter.ConfigProfileWriteResult | undefined
    let missingDelete = false
    let definitelyNotWritten = false
    try {
        await checkedPin(pin)
        const target: configWriter.ConfigProfileTarget = { provider: "windows", kind, id }
        configResult = input === undefined
            ? await configWriter.deleteConfigProfile(target, revision, pin)
            : await configWriter.setConfigProfile(target, input.metadata, revision, pin)
        await checkedPin(pin)
    } catch (error: unknown) {
        missingDelete = input === undefined && error instanceof CredentialError && error.code === "missing"
        definitelyNotWritten = missingDelete || error instanceof configWriter.ConfigProfileWriteError
    }

    try {
        const currentRevision = await readRevision(pin)
        if (missingDelete && currentRevision === revision) configResult = { status: "written", revision }
        if (configResult?.status !== "written") {
            // Do not undo the native side when the config commit may have succeeded.
            if (!definitelyNotWritten && currentRevision !== revision) return { status: "unknown" }
            return changed ? { status: await restorePair(kind, id, pin, before, written) } : { status: "failed" }
        }
        if (currentRevision !== configResult.revision || !samePair(await readPair(kind, id, pin), written)) {
            return { status: "unknown" }
        }
        const legacy = await windows.createWindowsRuntimeLegacyProvider(pin).read(kind, id)
        if (legacy.status !== "missing" || await readRevision(pin) !== configResult.revision) return { status: "unknown" }
        return { status: "written" }
    } catch {
        return { status: "unknown" }
    }
}

export async function setWindowsSplitProfile(
    kind: CredentialKind, id: string, profile: unknown,
): Promise<WindowsSplitProvisionResult> {
    let normalized: string
    try { normalized = normalizeCredentialId(kind, id) } catch { throw new CredentialError("invalid") }
    return provision(kind, normalized, splitProfile(kind, profile))
}

export async function deleteWindowsSplitProfile(kind: CredentialKind, id: string): Promise<WindowsSplitProvisionResult> {
    let normalized: string
    try { normalized = normalizeCredentialId(kind, id) } catch { throw new CredentialError("invalid") }
    return provision(kind, normalized, undefined)
}

export async function setGuardedWindowsSplitProfile(
    kind: CredentialKind, id: string, profile: unknown, pin: Readonly<WindowsProfilePin>,
    expected: Readonly<WindowsSplitExpectedRevisions>,
): Promise<WindowsSplitProvisionResult> {
    let normalized: string
    try { normalized = normalizeCredentialId(kind, id) } catch { throw new CredentialError("invalid") }
    return provision(kind, normalized, splitProfile(kind, profile), snapshotGuard(pin, expected))
}

export async function deleteGuardedWindowsSplitProfile(
    kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>,
): Promise<WindowsSplitProvisionResult> {
    let normalized: string
    try { normalized = normalizeCredentialId(kind, id) } catch { throw new CredentialError("invalid") }
    return provision(kind, normalized, undefined, snapshotGuard(pin, expected))
}

import * as configWriter from "./config-profile-writer"
import { normalizeCredentialId } from "./lookup"
import { CredentialError, type CredentialKind } from "./types"
import { validateCredentialProfile } from "./validation"
import { readWindowsMetadata } from "./windows-runtime"
import {
    createWindowsRuntimeLegacyProvider, enumerateWindowsCredentialPairs, getWindowsProfilePin,
    readWindowsCredentialPair, type WindowsProfilePin,
} from "./windows"

export interface WindowsSplitInventoryEntry {
    readonly kind: CredentialKind
    readonly id: string
    readonly status: "complete" | "incomplete" | "legacy-conflict"
    readonly fields: readonly string[]
    readonly nativeStamp: string
}

export type WindowsSplitInventory =
    | { readonly status: "ok"; readonly configRevision: string; readonly profiles: readonly WindowsSplitInventoryEntry[] }
    | { readonly status: "drift" }

function checkedInventoryIds(kind: CredentialKind, values: string[]): string[] {
    if (!Array.isArray(values) || values.length > 128) throw new CredentialError("too_large")
    const ids = new Set<string>()
    for (const id of values) {
        if (typeof id !== "string" || normalizeCredentialId(kind, id) !== id || ids.has(id)) throw new CredentialError("invalid")
        ids.add(id)
    }
    return [...ids].sort()
}

// Revisions and native stamps are non-enumerable because they can aid offline guessing.
export async function inventoryWindowsSplitProfiles(pin: Readonly<WindowsProfilePin>): Promise<WindowsSplitInventory> {
    try {
        const snapshot = { sid: pin.sid, authenticationId: pin.authenticationId }
        const assertPin = async (): Promise<void> => {
            const actual = await getWindowsProfilePin(snapshot.sid)
            if (actual.sid !== snapshot.sid || actual.authenticationId !== snapshot.authenticationId) throw new CredentialError("denied")
        }
        await assertPin()
        const revision = await configWriter.readConfigProfileRevision(snapshot, "native")
        const metadata = await readWindowsMetadata(undefined, snapshot)
        const legacy = createWindowsRuntimeLegacyProvider(snapshot)
        if (legacy.enumerate === undefined) throw new CredentialError("unsupported")
        const profiles: WindowsSplitInventoryEntry[] = []
        const saved: { kind: CredentialKind; id: string; nativeStamp: string }[] = []
        const inventories: { kind: CredentialKind; pairs: string[]; legacy: string[] }[] = []
        for (const kind of ["db", "rest", "ssh"] as const) {
            const pairs = checkedInventoryIds(kind, await enumerateWindowsCredentialPairs(kind, snapshot))
            const old = checkedInventoryIds(kind, await legacy.enumerate(kind))
            const configured = Object.keys(metadata[kind] ?? {})
            const ids = checkedInventoryIds(kind, [...new Set([...pairs, ...old, ...configured])])
            if (profiles.length + ids.length > 128) throw new CredentialError("too_large")
            inventories.push({ kind, pairs, legacy: old })
            for (const id of ids) {
                const pair = await readWindowsCredentialPair(kind, id, snapshot)
                if (pair.status === "unavailable") throw new CredentialError("unavailable")
                if ((pair.status === "found") !== pairs.includes(id)) return { status: "drift" }
                const nativeStamp = pair.status === "found" ? pair.stamp : "missing"
                const fields = { ...(metadata[kind]?.[id] ?? {}), ...(pair.status === "found" ? pair.pair : {}) }
                const status = old.includes(id) ? "legacy-conflict"
                    : validateCredentialProfile(kind, fields).status === "found" ? "complete" : "incomplete"
                const entry = { kind, id, status, fields: Object.keys(fields).sort() } as unknown as WindowsSplitInventoryEntry
                Object.defineProperty(entry, "nativeStamp", { value: nativeStamp, enumerable: false })
                profiles.push(entry)
                saved.push({ kind, id, nativeStamp })
            }
        }
        for (const inventory of inventories) {
            const pairs = checkedInventoryIds(inventory.kind, await enumerateWindowsCredentialPairs(inventory.kind, snapshot))
            const old = checkedInventoryIds(inventory.kind, await legacy.enumerate(inventory.kind))
            if (JSON.stringify(pairs) !== JSON.stringify(inventory.pairs)
                || JSON.stringify(old) !== JSON.stringify(inventory.legacy)) return { status: "drift" }
        }
        for (const item of saved) {
            const pair = await readWindowsCredentialPair(item.kind, item.id, snapshot)
            if (pair.status === "unavailable") throw new CredentialError("unavailable")
            if ((pair.status === "found" ? pair.stamp : "missing") !== item.nativeStamp) return { status: "drift" }
        }
        if (await configWriter.readConfigProfileRevision(snapshot, "native") !== revision) return { status: "drift" }
        await assertPin()
        const result = { status: "ok", profiles } as unknown as Extract<WindowsSplitInventory, { status: "ok" }>
        Object.defineProperty(result, "configRevision", { value: revision, enumerable: false })
        return result
    } catch (error: unknown) {
        try {
            if (error instanceof CredentialError) {
                const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value
                if (code === "denied" || code === "invalid" || code === "too_large" || code === "unavailable"
                    || code === "unsupported" || code === "unsafe_location" || code === "locked") {
                    throw new CredentialError(code)
                }
            }
        } catch (sanitized: unknown) {
            if (sanitized instanceof CredentialError) throw sanitized
        }
        throw new CredentialError("failed")
    }
}

import { normalizeEnvKey } from "../utils/envkey"
import {
    CredentialError,
    WINDOWS_CREDENTIAL_MAX_BYTES,
    type CredentialKind,
    type CredentialProfileInput,
    type CredentialProvider,
    type CredentialReadResult,
} from "./types"
import { parseCredentialEnvelope, serializeCredentialEnvelope, validateCredentialProfile } from "./validation"
import {
    runWindowsCredentialOperation,
    WindowsCredentialProcessError,
    type WindowsCredentialIdentity,
    type WindowsCredentialProcessOptions,
    type WindowsCredentialResponse,
} from "./windows-process"

export type { WindowsCredentialIdentity, WindowsCredentialProcessOptions } from "./windows-process"

export interface WindowsProfilePin {
    readonly sid: string
    readonly authenticationId: string
}

const profileStamps = new WeakMap<CredentialReadResult, string>()

export function getWindowsProfileStamp(result: CredentialReadResult): string | undefined {
    return profileStamps.get(result)
}

function buildWindowsCredentialTarget(kind: CredentialKind, id: string): string {
    if ((kind !== "ssh" && kind !== "db" && kind !== "rest") || typeof id !== "string") {
        throw new CredentialError("invalid")
    }

    let normalizedId: string
    try {
        normalizedId = normalizeEnvKey(id, { allowHyphen: kind === "ssh" })
    } catch {
        throw new CredentialError("invalid")
    }

    const target = `AutoCode/v1/${kind}/${normalizedId}`
    if (target.length > 32767) {
        throw new CredentialError("invalid")
    }
    return target
}

function requireSuccessfulResponse(
    response: WindowsCredentialResponse,
): Extract<WindowsCredentialResponse, { status: "ok" }> {
    if (response.status === "missing" || response.status === "unavailable") {
        throw new WindowsCredentialProcessError(response.status, response.nativeCode)
    }
    if (response.status !== "ok") {
        throw new CredentialError("failed")
    }
    return response
}

export function createWindowsCredentialProvider(options?: WindowsCredentialProcessOptions, strictInventory = false): CredentialProvider {
    return createProvider(options, strictInventory)
}

export function createWindowsProfileProvider(pin: WindowsProfilePin): CredentialProvider {
    const snapshot: WindowsProfilePin = { sid: pin.sid, authenticationId: pin.authenticationId }
    return createProvider({ expectedSid: snapshot.sid }, true, snapshot)
}

function createProvider(options: WindowsCredentialProcessOptions | undefined, strictInventory: boolean, pin?: WindowsProfilePin): CredentialProvider {
    return {
        async read(kind: CredentialKind, normalizedId: string): Promise<CredentialReadResult> {
            const target = buildWindowsCredentialTarget(kind, normalizedId)
            const response = await runWindowsCredentialOperation(pin === undefined
                ? { operation: "read", target }
                : { operation: "profile-read", target, authenticationId: pin.authenticationId }, options)
            if (response.status === "missing" || response.status === "unavailable") {
                if (pin !== undefined && response.status === "missing" && response.nativeCode !== 1168) {
                    throw new CredentialError("failed")
                }
                const result: CredentialReadResult = { status: response.status }
                if (response.nativeCode !== undefined) {
                    Object.defineProperty(result, "nativeCode", { value: response.nativeCode, enumerable: false })
                }
                return result
            }

            const success = requireSuccessfulResponse(response)
            if (typeof success.payload !== "string") {
                throw new CredentialError("failed")
            }
            if (pin !== undefined && (typeof success.stamp !== "string"
                || /^[0-9A-F]{64}$/.exec(success.stamp)?.[0] !== success.stamp)) {
                throw new CredentialError("failed")
            }
            const profile = parseCredentialEnvelope(kind, success.payload, WINDOWS_CREDENTIAL_MAX_BYTES)
            const result = validateCredentialProfile(kind, profile)
            if (pin !== undefined && typeof success.stamp === "string") profileStamps.set(result, success.stamp)
            return result
        },
        async enumerate(kind: CredentialKind): Promise<string[]> {
            const response = await runWindowsCredentialOperation(pin === undefined
                ? { operation: strictInventory ? "enumerate-strict" : "enumerate", kind }
                : { operation: "profile-enumerate", kind, authenticationId: pin.authenticationId }, options)
            const success = requireSuccessfulResponse(response)
            if (!Array.isArray(success.ids)) {
                throw new CredentialError("failed")
            }
            return success.ids
        },
    }
}

export async function getWindowsProfilePin(expectedSid?: string): Promise<WindowsProfilePin> {
    const response = requireSuccessfulResponse(await runWindowsCredentialOperation({ operation: "profile-identity" }, { expectedSid }))
    if (typeof response.profileSid !== "string" || /^S-\d+(?:-\d+)+$/.exec(response.profileSid)?.[0] !== response.profileSid
        || typeof response.authenticationId !== "string"
        || /^[0-9A-F]{16}$/.exec(response.authenticationId)?.[0] !== response.authenticationId
        || (expectedSid !== undefined && response.profileSid !== expectedSid)) {
        throw new CredentialError("failed")
    }
    return { sid: response.profileSid, authenticationId: response.authenticationId }
}

export async function writeGuardedWindowsProfile<K extends CredentialKind>(
    kind: K,
    id: string,
    profile: CredentialProfileInput<K>,
    pin: Readonly<WindowsProfilePin>,
    expectedStamp: string,
): Promise<void> {
    if (expectedStamp !== "missing" && /^[0-9A-F]{64}$/.exec(expectedStamp)?.[0] !== expectedStamp) {
        throw new CredentialError("invalid")
    }
    const target = buildWindowsCredentialTarget(kind, id)
    const validation = validateCredentialProfile(kind, profile)
    if (validation.status !== "found") throw new CredentialError("incomplete")
    const payload = serializeCredentialEnvelope(kind, validation.profile, WINDOWS_CREDENTIAL_MAX_BYTES)
    const response = await runWindowsCredentialOperation({
        operation: "profile-write", target, payload, authenticationId: pin.authenticationId, expectedStamp,
    }, { expectedSid: pin.sid })
    requireSuccessfulResponse(response)
}

// Services may use another logon context; provision under the service account/logon token.
// Call getWindowsCredentialIdentity there, then pass expectedSid to prevent wrong-account writes.
// Matching SIDs do not prove the same logon session or credential access; native 1312 remains unavailable.
export async function writeWindowsProfile<K extends CredentialKind>(
    kind: K,
    id: string,
    profile: CredentialProfileInput<K>,
    options?: WindowsCredentialProcessOptions,
): Promise<void> {
    const target = buildWindowsCredentialTarget(kind, id)
    const validation = validateCredentialProfile(kind, profile)
    if (validation.status === "incomplete") {
        throw new CredentialError("incomplete")
    }
    const payload = serializeCredentialEnvelope(kind, validation.profile, WINDOWS_CREDENTIAL_MAX_BYTES)
    const response = await runWindowsCredentialOperation({ operation: "write", target, payload }, options)
    requireSuccessfulResponse(response)
}

export async function deleteWindowsProfile(
    kind: CredentialKind,
    id: string,
    options?: WindowsCredentialProcessOptions,
): Promise<boolean> {
    const target = buildWindowsCredentialTarget(kind, id)
    const response = await runWindowsCredentialOperation({ operation: "delete", target }, options)
    if (response.status === "missing") {
        return false
    }
    requireSuccessfulResponse(response)
    return true
}

export async function deleteGuardedWindowsProfile(
    kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expectedStamp: string,
): Promise<void> {
    if (/^[0-9A-F]{64}$/.exec(expectedStamp)?.[0] !== expectedStamp) throw new CredentialError("invalid")
    const response = await runWindowsCredentialOperation({
        operation: "profile-delete", target: buildWindowsCredentialTarget(kind, id),
        authenticationId: pin.authenticationId, expectedStamp,
    }, { expectedSid: pin.sid })
    requireSuccessfulResponse(response)
}

export async function getWindowsCredentialIdentity(
    options?: WindowsCredentialProcessOptions,
): Promise<WindowsCredentialIdentity> {
    const response = requireSuccessfulResponse(await runWindowsCredentialOperation({ operation: "identity" }, options))
    const identity = response.identity
    if (typeof identity !== "object" || identity === null
        || typeof identity.sid !== "string" || typeof identity.account !== "string") {
        throw new CredentialError("failed")
    }
    return identity
}

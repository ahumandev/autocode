import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { win32 } from "node:path"
import { TextDecoder } from "node:util"
import { parseGlobalCredentialProfiles } from "../config"
import type { CredentialConfigProfiles } from "./config-profiles"
import { MAX_PLAINTEXT_STORE_BYTES, resolvePlaintextCredentialStorePath } from "./plaintext"
import { CredentialError, type CredentialKind, type CredentialProvider, type CredentialReadResult } from "./types"
import { runWindowsCredentialOperation } from "./windows-process"
import {
    createWindowsRuntimeLegacyProvider,
    enumerateWindowsCredentialPairs,
    getWindowsProfilePin,
    readWindowsCredentialPair,
    type WindowsCredentialPairReadResult,
    type WindowsProfilePin,
} from "./windows"

export async function readWindowsMetadata(globalConfigRoot: string | undefined, pin: WindowsProfilePin): Promise<CredentialConfigProfiles> {
    const storePath = await resolvePlaintextCredentialStorePath({ globalConfigRoot, expectedSid: pin.sid })
    const configPath = win32.join(win32.dirname(win32.dirname(storePath)), "autocode.jsonc")
    const response = await runWindowsCredentialOperation({
        operation: "profile-config-read", path: configPath, authenticationId: pin.authenticationId,
    }, { expectedSid: pin.sid })
    if (response.status === "missing") {
        if (response.nativeCode !== 2) throw new CredentialError("failed")
        return {}
    }
    if (response.status === "unavailable") throw new CredentialError("unavailable")
    if (response.status !== "ok" || typeof response.payload !== "string" || typeof response.stamp !== "string") {
        throw new CredentialError("failed")
    }
    const bytes = Buffer.from(response.payload, "base64")
    try {
        if (bytes.length > MAX_PLAINTEXT_STORE_BYTES || bytes.toString("base64") !== response.payload
            || createHash("sha256").update(bytes).digest("hex").toUpperCase() !== response.stamp) {
            throw new CredentialError("failed")
        }
        try {
            return parseGlobalCredentialProfiles(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)).windows ?? {}
        } catch {
            throw new CredentialError("invalid")
        }
    } finally {
        bytes.fill(0)
    }
}

interface WindowsRuntimeDependencies {
    getPin: () => Promise<WindowsProfilePin>
    readMetadata: (root: string | undefined, pin: WindowsProfilePin) => Promise<CredentialConfigProfiles>
    readPair: (kind: CredentialKind, id: string, pin: WindowsProfilePin) => Promise<WindowsCredentialPairReadResult>
    enumeratePairs: (kind: CredentialKind, pin: WindowsProfilePin) => Promise<string[]>
    legacyProvider: (pin: WindowsProfilePin) => CredentialProvider
}

const DEFAULT_DEPENDENCIES: WindowsRuntimeDependencies = {
    getPin: getWindowsProfilePin,
    readMetadata: readWindowsMetadata,
    readPair: readWindowsCredentialPair,
    enumeratePairs: enumerateWindowsCredentialPairs,
    legacyProvider: createWindowsRuntimeLegacyProvider,
}

export function createWindowsRuntimeProvider(
    globalConfigRoot?: string, dependencies: WindowsRuntimeDependencies = DEFAULT_DEPENDENCIES,
): CredentialProvider {
    return {
        async read(kind: CredentialKind, id: string): Promise<CredentialReadResult> {
            let pin: WindowsProfilePin
            try {
                pin = await dependencies.getPin()
            } catch (error: unknown) {
                if (error instanceof CredentialError && error.code === "unavailable") return { status: "unavailable" }
                throw error
            }
            const pair = await dependencies.readPair(kind, id, pin)
            if (pair.status === "unavailable") return { status: "unavailable" }
            if (pair.status === "missing") {
                const legacy = await dependencies.legacyProvider(pin).read(kind, id)
                if (legacy.status !== "missing") return legacy
            }
            const configured = (await dependencies.readMetadata(globalConfigRoot, pin))[kind]
            const hasMetadata = configured !== undefined && Object.hasOwn(configured, id)
            if (pair.status === "found") {
                return { status: "found", profile: { ...(hasMetadata ? configured[id] : {}), ...pair.pair } }
            }
            if (hasMetadata) return { status: "found", profile: configured[id] }
            return { status: "missing" }
        },
        async enumerate(kind: CredentialKind): Promise<string[]> {
            const pin = await dependencies.getPin()
            const configured = (await dependencies.readMetadata(globalConfigRoot, pin))[kind]
            const legacy = dependencies.legacyProvider(pin)
            if (legacy.enumerate === undefined) throw new CredentialError("unsupported")
            const [pairs, profiles] = await Promise.all([
                dependencies.enumeratePairs(kind, pin), legacy.enumerate(kind),
            ])
            return [...new Set([...Object.keys(configured ?? {}), ...pairs, ...profiles])].sort()
        },
    }
}

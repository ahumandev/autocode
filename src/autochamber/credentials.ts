import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { lstat } from "node:fs/promises"
import { join, win32 } from "node:path"
import { types } from "node:util"
import { enumerateAutocodeConfigCandidates, loadAutocodeConfigDetails, parseGlobalCredentialProfiles } from "../config"
import { ConfigProfileWriteError, deleteConfigProfile, readConfigProfileRevision, setConfigProfile } from "../credentials/config-profile-writer"
import { createLinuxSecretServiceWriter, LinuxProfilePartialError, LinuxProfilePreconditionError, type LinuxSecretServiceWriter } from "../credentials/linux"
import { normalizeCredentialId } from "../credentials/lookup"
import { createPlaintextCredentialProvider, MAX_PLAINTEXT_STORE_BYTES, readPlaintextCredentialStore, readSecureAutocodeConfig, resolveTextCredentialStorePath } from "../credentials/plaintext"
import type { CredentialConfigProfiles } from "../credentials/config-profiles"
import { createPinnedWindowsPlaintextProvider, deletePinnedWindowsPlaintextProfile, deletePlaintextProfile, PlaintextProfilePreconditionError, writePinnedWindowsPlaintextProfile, writePlaintextProfile } from "../credentials/provision"
import {
    CredentialError,
    isCredentialProviderPolicy,
    type CredentialErrorCode,
    type CredentialKind,
    type CredentialProfileInput,
    type CredentialProvider,
    type CredentialProviderPolicy,
    type CredentialReadResult,
} from "../credentials/types"
import { validateCredentialProfile } from "../credentials/validation"
import { createWindowsProfileProvider, deleteGuardedWindowsProfile, getWindowsProfilePin, getWindowsProfileStamp, writeGuardedWindowsProfile, type WindowsProfilePin } from "../credentials/windows"
import { readWindowsCredentialPair } from "../credentials/windows"
import { readWindowsMetadata } from "../credentials/windows-runtime"
import { runWindowsCredentialOperation } from "../credentials/windows-process"
import { inventoryWindowsSplitProfiles, type WindowsSplitInventory } from "../credentials/windows-split-inventory"
import { deleteGuardedWindowsSplitProfile, setGuardedWindowsSplitProfile, type WindowsSplitExpectedRevisions, type WindowsSplitProvisionResult } from "../credentials/windows-split-provision"
import { detectDbAdapter, normalizeConnectionString } from "../utils/db-connection"
import { resolveOpenCodePaths } from "../utils/paths"

export type CredentialServiceProvider = "windows" | "linux" | "text"
export type CredentialServiceErrorCode =
    | "invalid_request" | "confirmation_required" | "plaintext_confirmation_required"
    | "provider_not_allowed" | "provider_unavailable" | "duplicate_profile"
    | "profile_not_found" | "profile_shadowed" | "stale_revision" | "profile_drift" | "write_failed" | "partial_write" | "unknown_write" | "rolled_back"

export type CredentialServiceResult<T> =
    | { ok: true; data: T }
    | { ok: false; error: { code: CredentialServiceErrorCode; message: string } }

export interface CredentialProfileSummary {
    kind: CredentialKind
    id: string
    provider: CredentialServiceProvider
    readOnly: boolean
    unavailable: boolean
    configured: Record<string, boolean>
    values?: Partial<Record<"host" | "username" | "port" | "keyfile" | "agent" | "connection" | "password", string>>
    revision?: string
}

export interface CredentialProviderSummary {
    provider: CredentialServiceProvider
    supported: boolean
    readOnly: boolean
    unavailable: boolean
    truncated: boolean
}

export interface CredentialProfileList {
    profiles: CredentialProfileSummary[]
    providers: CredentialProviderSummary[]
    truncated: boolean
    policy: CredentialProviderPolicy
    createDestination?: CredentialServiceProvider
}

export type CredentialFieldEdit = { op: "keep" } | { op: "clear" } | { op: "set"; value: string }
export interface CreateCredentialProfileInput {
    kind: CredentialKind
    id: string
    provider: CredentialServiceProvider
    expectedPolicy?: CredentialProviderPolicy
    fields: Record<string, string>
    confirmPlaintext?: boolean
}
export interface UpdateCredentialProfileInput {
    kind: CredentialKind
    id: string
    provider: CredentialServiceProvider
    revision: string
    confirm?: boolean
    fields: Record<string, CredentialFieldEdit>
    confirmPlaintext?: boolean
}

export type CredentialWritePrecondition =
    | { status: "missing" }
    | { status: "found"; profile: Readonly<Record<string, string>> }

// All dependencies are server-only and must not be constructed from request data.
export interface CredentialProfileServiceOptions {
    platform?: NodeJS.Platform
    expectedSid?: string
    scope?: { kind: "global" } | { kind: "applied"; worktree?: string; directory?: string } | { kind: "worktree"; worktree: string }
    loadPolicy?: () => Promise<CredentialProviderPolicy>
    getWindowsIdentity?: (expectedSid?: string) => Promise<WindowsProfilePin>
    // On Windows, injected providers must enforce the supplied pin for each operation.
    createProvider?: (provider: CredentialServiceProvider, expectedSid?: string, pin?: Readonly<WindowsProfilePin>) => Promise<CredentialProvider>
    // Only a trusted provider that reports every native target may assert completeness.
    windowsInventoryComplete?: boolean
    // Injected providers must bind stamps to their exact raw native blobs.
    getWindowsStamp?: (result: CredentialReadResult) => string | undefined
    // Injected Windows writers must enforce the pin and raw-stamp precondition at the actual write.
    writeWindows?: (kind: CredentialKind, id: string, fields: Readonly<Record<string, string>>, pin: Readonly<WindowsProfilePin>, expectedStamp: string) => Promise<void>
    deleteWindows?: (kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expectedStamp: string) => Promise<void>
    linuxWriter?: LinuxSecretServiceWriter
    windowsSplitInventory?: (pin: Readonly<WindowsProfilePin>) => Promise<WindowsSplitInventory>
    windowsSplitRead?: (kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>) => Promise<CredentialReadResult>
    windowsSplitSet?: (kind: CredentialKind, id: string, fields: Readonly<Record<string, string>>, pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>) => Promise<WindowsSplitProvisionResult>
    windowsSplitDelete?: (kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>) => Promise<WindowsSplitProvisionResult>
    // On Windows, plaintext writers must enforce the supplied pin at the actual write.
    writePlaintextAtomic?: (
        kind: CredentialKind, id: string, fields: Readonly<Record<string, string>>,
        expected: CredentialWritePrecondition, expectedSid?: string, pin?: Readonly<WindowsProfilePin>,
    ) => Promise<void>
    deletePlaintextAtomic?: (
        kind: CredentialKind, id: string, expected: CredentialWritePrecondition,
        expectedSid?: string, pin?: Readonly<WindowsProfilePin>,
    ) => Promise<void>
}

export interface CredentialProfileService {
    listCredentialProfiles(): Promise<CredentialServiceResult<CredentialProfileList>>
    createCredentialProfile(input: unknown): Promise<CredentialServiceResult<CredentialProfileSummary>>
    updateCredentialProfile(input: unknown): Promise<CredentialServiceResult<CredentialProfileSummary>>
    deleteCredentialProfile(input: unknown): Promise<CredentialServiceResult<{ deleted: true }>>
}

const FIELDS: Readonly<Record<CredentialKind, readonly string[]>> = {
    rest: ["authorization", "username", "password"],
    ssh: ["host", "username", "port", "keyfile", "agent", "password", "keypass"],
    db: ["connection", "username", "password"],
}
const KINDS: readonly CredentialKind[] = ["db", "rest", "ssh"]
const PROVIDERS: readonly CredentialServiceProvider[] = ["windows", "linux", "text"]
const MAX_CANDIDATES = 128
const MAX_ID_LENGTH = 256
const MESSAGES: Readonly<Record<CredentialServiceErrorCode, string>> = {
    invalid_request: "Invalid credential request.",
    confirmation_required: "Credential deletion confirmation is required.",
    plaintext_confirmation_required: "Plaintext credentials are stored unencrypted; confirmation is required.",
    provider_not_allowed: "Credential provider is not allowed.",
    provider_unavailable: "Credential provider is unavailable.",
    duplicate_profile: "Credential profile already exists.",
    profile_not_found: "Credential profile was not found.",
    profile_shadowed: "Credential profile is shadowed.",
    stale_revision: "Credential profile revision is stale.",
    profile_drift: "Credential profile cannot be safely updated.",
    write_failed: "Credential write failed.",
    partial_write: "Credential mutation may have partially completed. Refresh and verify the profile before retrying.",
    unknown_write: "Credential mutation outcome is unknown. Refresh and verify both stores before retrying.",
    rolled_back: "Credential write failed and the native change was rolled back. Refresh before retrying.",
}

class ServiceFailure {
    constructor(readonly code: CredentialServiceErrorCode) {}
}

function fail(code: CredentialServiceErrorCode): never {
    throw new ServiceFailure(code)
}

function failure<T>(error: unknown, fallback: CredentialServiceErrorCode): CredentialServiceResult<T> {
    try {
        const code = !types.isProxy(error) && error instanceof ServiceFailure ? error.code : fallback
        return { ok: false, error: { code, message: MESSAGES[code] } }
    } catch {
        return { ok: false, error: { code: fallback, message: MESSAGES[fallback] } }
    }
}

function inventoryErrorCategory(error: unknown): CredentialErrorCode | "unknown" {
    try {
        if (types.isProxy(error) || !(error instanceof CredentialError)) return "unknown"
        const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value
        switch (code) {
            case "locked": case "denied": case "invalid": case "unsafe_location": case "too_large":
            case "failed": case "missing": case "incomplete": case "unavailable": case "unsupported":
                return code
            default:
                return "unknown"
        }
    } catch {
        return "unknown"
    }
}

function object(value: unknown, allowed: readonly string[]): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value) || types.isProxy(value)) fail("invalid_request")
    const prototype: unknown = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) fail("invalid_request")
    const copy: Record<string, unknown> = Object.create(null)
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || !allowed.includes(key)) fail("invalid_request")
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail("invalid_request")
        copy[key] = descriptor.value
    }
    return copy
}

interface Request {
    kind: CredentialKind
    id: string
    provider: CredentialServiceProvider
    fields: Record<string, string | CredentialFieldEdit>
    revision?: string
    confirmPlaintext: boolean
    expectedPolicy?: CredentialProviderPolicy
}

function parseRequest(input: unknown, update: boolean): Request {
    const source = object(input, update
        ? ["kind", "id", "provider", "revision", "confirm", "fields", "confirmPlaintext"]
        : ["kind", "id", "provider", "fields", "confirmPlaintext", "expectedPolicy"])
    const kind = source.kind
    if (kind !== "ssh" && kind !== "rest" && kind !== "db") fail("invalid_request")
    if (typeof source.id !== "string" || source.id.length > MAX_ID_LENGTH) fail("invalid_request")
    const id = normalizeCredentialId(kind, source.id)
    const provider = source.provider
    if (provider !== "windows" && provider !== "linux" && provider !== "text") fail("invalid_request")
    if (source.confirmPlaintext !== undefined && typeof source.confirmPlaintext !== "boolean") fail("invalid_request")
    if (source.expectedPolicy !== undefined && !isCredentialProviderPolicy(source.expectedPolicy)) fail("invalid_request")
    if (update && source.confirm !== undefined && typeof source.confirm !== "boolean") fail("invalid_request")
    if (update && (typeof source.revision !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(source.revision))) fail("invalid_request")
    const rawFields = object(source.fields, FIELDS[kind])
    const fields: Record<string, string | CredentialFieldEdit> = Object.create(null)
    for (const [key, value] of Object.entries(rawFields)) {
        if (!update) {
            if (typeof value !== "string" || !value.trim()) fail("invalid_request")
            fields[key] = value
            continue
        }
        const edit = object(value, ["op", "value"])
        if (edit.op === "keep" || edit.op === "clear") {
            if (Object.hasOwn(edit, "value")) fail("invalid_request")
            fields[key] = { op: edit.op }
        } else if (edit.op === "set" && typeof edit.value === "string" && edit.value.trim()) {
            fields[key] = { op: "set", value: edit.value }
        } else {
            fail("invalid_request")
        }
    }
    return {
        kind, id, provider, fields,
        revision: typeof source.revision === "string" ? source.revision : undefined,
        confirmPlaintext: source.confirmPlaintext === true,
        ...(source.expectedPolicy === undefined ? {} : { expectedPolicy: source.expectedPolicy as CredentialProviderPolicy }),
    }
}

function copyProfile(kind: CredentialKind, input: unknown): Record<string, string> {
    let source: Record<string, unknown>
    try {
        source = object(input, FIELDS[kind])
    } catch {
        return fail("profile_drift")
    }
    const result: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(source)) {
        if (typeof value !== "string") fail("profile_drift")
        result[key] = value
    }
    return result
}

function usableProfile(kind: CredentialKind, fields: Record<string, string>): boolean {
    try {
        if (validateCredentialProfile(kind, fields).status !== "found") return false
        if (Object.values(fields).some((value: string): boolean => !value.trim())) return false
        if (kind === "rest") {
            return fields.authorization !== undefined
                ? fields.username === undefined && fields.password === undefined
                : fields.username !== undefined && fields.password !== undefined
        }
        if (kind === "ssh") {
            if (fields.port !== undefined && (!/^[0-9]+$/.test(fields.port)
                || Number(fields.port) < 1 || Number(fields.port) > 65535)) return false
            return Boolean(fields.password || fields.agent || fields.keyfile) && (!fields.keypass || Boolean(fields.keyfile))
        }
        detectDbAdapter(normalizeConnectionString(fields.connection.trim()))
        return true
    } catch {
        return false
    }
}

function providerOrder(policy: CredentialProviderPolicy, platform: NodeJS.Platform): CredentialServiceProvider[] {
    if (policy === "auto") {
        return platform === "win32" ? ["windows", "text"] : platform === "linux" ? ["linux", "text"] : ["text"]
    }
    return [policy]
}

interface Inventory {
    ids: Record<CredentialKind, Set<string>>
    unavailable: boolean
    truncated: boolean
    verified: boolean
    provider?: CredentialProvider
    stamps: Map<string, string>
    split?: Extract<WindowsSplitInventory, { status: "ok" }>
    textConfig?: CredentialConfigProfiles
    legacyText?: CredentialProvider
}

interface Snapshot {
    policy: CredentialProviderPolicy
    sid?: string
    pin?: Readonly<WindowsProfilePin>
    order: CredentialServiceProvider[]
    inventories: Record<CredentialServiceProvider, Inventory>
    configRevision?: string
}

function emptyInventory(): Inventory {
    return { ids: { db: new Set(), rest: new Set(), ssh: new Set() }, unavailable: true, truncated: false, verified: false, stamps: new Map() }
}

export function createCredentialProfileService(options: CredentialProfileServiceOptions = {}): CredentialProfileService {
    const platform = options.platform ?? process.platform
    const scope = options.scope
    const worktreeScope = scope?.kind === "worktree" ? { worktree: scope.worktree } : undefined
    const key = randomBytes(32)
    let pinnedWindowsProfile: Readonly<WindowsProfilePin> | undefined
    let mutationGate: Promise<void> = Promise.resolve()

    async function loadPolicy(): Promise<CredentialProviderPolicy> {
        if (options.loadPolicy !== undefined) {
            const policy = await options.loadPolicy()
            if (!isCredentialProviderPolicy(policy)) fail("provider_unavailable")
            return policy
        }
        const context = scope?.kind === "worktree" ? { worktree: scope.worktree, directory: scope.worktree }
            : scope?.kind === "applied" && scope.worktree !== undefined && scope.directory !== undefined
                ? { worktree: scope.worktree, directory: scope.directory } : {}
        const details = await loadAutocodeConfigDetails(context)
        if (details.failure !== undefined || details.config === undefined) {
            fail("provider_unavailable")
        }
        return details.config.credentials.provider
    }

    async function identity(): Promise<Readonly<WindowsProfilePin> | undefined> {
        if (platform !== "win32") {
            if (options.expectedSid !== undefined) fail("provider_unavailable")
            return undefined
        }
        const observed = await (options.getWindowsIdentity ?? getWindowsProfilePin)(pinnedWindowsProfile?.sid ?? options.expectedSid)
        if (typeof observed !== "object" || observed === null) fail("provider_unavailable")
        const sid = observed.sid
        const authenticationId = observed.authenticationId
        if (typeof sid !== "string" || /^S-\d+(?:-\d+)+$/.exec(sid)?.[0] !== sid
            || typeof authenticationId !== "string"
            || /^[0-9A-F]{16}$/.exec(authenticationId)?.[0] !== authenticationId
            || (options.expectedSid !== undefined && sid !== options.expectedSid)
            || (pinnedWindowsProfile !== undefined && (sid !== pinnedWindowsProfile.sid
                || authenticationId !== pinnedWindowsProfile.authenticationId))) fail("provider_unavailable")
        pinnedWindowsProfile ??= Object.freeze({ sid, authenticationId })
        return pinnedWindowsProfile
    }

    async function createProvider(provider: CredentialServiceProvider, sid?: string, pin?: Readonly<WindowsProfilePin>): Promise<CredentialProvider> {
        if (options.createProvider !== undefined) return options.createProvider(provider, sid, pin)
        if (provider === "text") {
            if (platform === "win32") {
                if (pin === undefined || pin.sid !== sid) return fail("provider_unavailable")
                return createPinnedWindowsPlaintextProvider(pin)
            }
            return createPlaintextCredentialProvider({ expectedSid: sid,
                ...(scope?.kind === "applied" ? { worktree: scope.worktree, directory: scope.directory } : {}) })
        }
        if (provider === "windows" && platform === "win32") {
            if (pin === undefined || pin.sid !== sid) return fail("provider_unavailable")
            return createWindowsProfileProvider(pin)
        }
        if (provider === "linux" && platform === "linux") {
            const module = await import("../credentials/linux.js")
            return module.createLinuxSecretServiceProvider({ strictInventory: true })
        }
        return fail("provider_unavailable")
    }

    function splitWindows(): boolean {
        return platform === "win32" && (options.windowsSplitInventory !== undefined
            ? options.windowsSplitRead !== undefined && options.windowsSplitSet !== undefined && options.windowsSplitDelete !== undefined
            : options.createProvider === undefined && process.platform === "win32")
    }

    function writable(provider: CredentialServiceProvider): boolean {
        if (scope?.kind === "applied" || (worktreeScope !== undefined && provider !== "text")) return false
        if (worktreeScope !== undefined && options.createProvider !== undefined) return false
        if (provider === "linux") return platform === "linux"
            && (options.linuxWriter !== undefined || (options.createProvider === undefined && process.platform === "linux"))
        if (provider === "text") return options.createProvider !== undefined ? options.writePlaintextAtomic !== undefined
            : platform === process.platform
        return splitWindows() || (platform === "win32" && options.createProvider !== undefined && options.writeWindows !== undefined)
    }

    function createDestination(current: Snapshot): CredentialServiceProvider | undefined {
        if (current.order.some((provider): boolean => !current.inventories[provider].verified
            || current.inventories[provider].unavailable)) return undefined
        return current.order.find((provider): boolean => writable(provider)
            && (provider !== "windows" || splitWindows() || options.writeWindows !== undefined))
    }

    async function readPinnedWindowsTextConfig(pin: Readonly<WindowsProfilePin>, expected?: string, configPath?: string): Promise<CredentialConfigProfiles> {
        const store = await resolveTextCredentialStorePath({ expectedSid: pin.sid })
        const path = configPath ?? win32.join(win32.dirname(win32.dirname(store)), "autocode.jsonc")
        const result = await runWindowsCredentialOperation({
            operation: "profile-config-read", path, authenticationId: pin.authenticationId,
        }, { expectedSid: pin.sid })
        if (result.status === "missing" && result.nativeCode === 2 && (expected === undefined || expected === "missing")) return {}
        if (result.status !== "ok" || typeof result.payload !== "string" || typeof result.stamp !== "string"
            || !/^[0-9A-F]{64}$/.test(result.stamp) || (expected !== undefined && result.stamp.toLowerCase() !== expected)
            || result.payload.length > Math.ceil(MAX_PLAINTEXT_STORE_BYTES / 3) * 4
            || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.payload)) {
            return fail("provider_unavailable")
        }
        const bytes = Buffer.from(result.payload, "base64")
        try {
            if (bytes.length > MAX_PLAINTEXT_STORE_BYTES || bytes.toString("base64") !== result.payload
                || createHash("sha256").update(bytes).digest("hex").toUpperCase() !== result.stamp) fail("provider_unavailable")
            const contents = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
            const profiles = parseGlobalCredentialProfiles(contents).text ?? {}
            await identity()
            return profiles
        } finally {
            bytes.fill(0)
        }
    }

    async function snapshot(allowIdentityUnavailable: boolean = false): Promise<Snapshot> {
        const policy = await loadPolicy()
        let pin: Readonly<WindowsProfilePin> | undefined
        let identityUnavailable = false
        try {
            pin = await identity()
        } catch (error) {
            if (!allowIdentityUnavailable) throw error
            identityUnavailable = true
        }
        const sid = pin?.sid
        const order = providerOrder(policy, platform)
        const inventories: Record<CredentialServiceProvider, Inventory> = {
            windows: emptyInventory(), linux: emptyInventory(), text: emptyInventory(),
        }
        let configRevision: string | undefined
        const configText = order.includes("text") && options.createProvider === undefined && platform === process.platform
        if (configText) {
            try {
                if (platform === "win32" && pin === undefined) fail("provider_unavailable")
                configRevision = await readConfigProfileRevision(pin, "text", worktreeScope)
            } catch {}
        }
        for (const name of order) {
            if (identityUnavailable) break
            const inventory = inventories[name]
            if ((name === "windows" && platform !== "win32") || (name === "linux" && platform !== "linux")) continue
            try {
                if (name === "windows" && splitWindows()) {
                    if (pin === undefined) fail("provider_unavailable")
                    const result = await (options.windowsSplitInventory ?? inventoryWindowsSplitProfiles)(pin)
                    if (result.status !== "ok" || result.profiles.length > MAX_CANDIDATES
                        || (result.configRevision !== "missing" && !/^[0-9a-f]{64}$/.test(result.configRevision))) fail("provider_unavailable")
                    inventory.split = result
                    for (const entry of result.profiles) {
                        if (!KINDS.includes(entry.kind) || normalizeCredentialId(entry.kind, entry.id) !== entry.id
                            || inventory.ids[entry.kind].has(entry.id)
                            || !["complete", "incomplete", "legacy-conflict"].includes(entry.status)
                            || (entry.nativeStamp !== "missing" && !/^[0-9A-F]{64}$/.test(entry.nativeStamp))
                            || !Array.isArray(entry.fields) || new Set(entry.fields).size !== entry.fields.length
                            || entry.fields.some((field): boolean => !FIELDS[entry.kind].includes(field))) fail("provider_unavailable")
                        inventory.ids[entry.kind].add(entry.id)
                        inventory.stamps.set(`${entry.kind}/${entry.id}`, entry.nativeStamp)
                    }
                    inventory.unavailable = false
                    inventory.verified = true
                    continue
                }
                let provider: CredentialProvider
                if (name === "text" && worktreeScope !== undefined && options.createProvider === undefined) {
                    if (configRevision === undefined) fail("provider_unavailable")
                    let configured: CredentialConfigProfiles
                    if (platform === "win32") {
                        if (pin === undefined) fail("provider_unavailable")
                        configured = await readPinnedWindowsTextConfig(pin, configRevision, join(worktreeScope.worktree, ".opencode", "autocode.jsonc"))
                    } else {
                        const file = await readSecureAutocodeConfig(join(worktreeScope.worktree, ".opencode", "autocode.jsonc"))
                        configured = file.status === "found" ? parseGlobalCredentialProfiles(file.contents).text ?? {} : {}
                    }
                    inventory.textConfig = configured
                    provider = {
                        async read(kind, id): Promise<CredentialReadResult> {
                            const profiles = configured[kind]
                            return profiles !== undefined && Object.hasOwn(profiles, id)
                                ? { status: "found", profile: profiles[id] } : { status: "missing" }
                        },
                        async enumerate(kind): Promise<string[]> {
                            return Object.keys(configured[kind] ?? {}).sort()
                        },
                    }
                } else if (name === "text" && platform === "win32" && options.createProvider === undefined) {
                    if (pin === undefined || configRevision === undefined) fail("provider_unavailable")
                    const configured = await readPinnedWindowsTextConfig(pin, configRevision)
                    if (scope?.kind === "applied" && scope.worktree !== undefined && scope.directory !== undefined) {
                        for (const candidate of enumerateAutocodeConfigCandidates({ worktree: scope.worktree, directory: scope.directory })) {
                            if (candidate.roles.includes("global")) continue
                            try {
                                await lstat(candidate.path)
                            } catch (error: unknown) {
                                if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") continue
                                throw error
                            }
                            const local = await readPinnedWindowsTextConfig(pin, undefined, candidate.path)
                            for (const kind of KINDS) if (local[kind] !== undefined) Object.assign(configured[kind] ??= {}, local[kind])
                        }
                    }
                    const legacy = await createPinnedWindowsPlaintextProvider(pin)
                    if (legacy.enumerate === undefined) fail("provider_unavailable")
                    inventory.textConfig = configured
                    inventory.legacyText = legacy
                    provider = {
                        async read(kind, id): Promise<CredentialReadResult> {
                            const profiles = configured[kind]
                            return profiles !== undefined && Object.hasOwn(profiles, id)
                                ? { status: "found", profile: profiles[id] } : legacy.read(kind, id)
                        },
                        async enumerate(kind): Promise<string[]> {
                            const ids = await legacy.enumerate!(kind)
                            return [...new Set([...Object.keys(configured[kind] ?? {}), ...ids])].sort()
                        },
                    }
                } else provider = await createProvider(name, sid, pin)
                if (provider.enumerate === undefined) continue
                inventory.provider = provider
                inventory.unavailable = false
                for (const kind of KINDS) {
                    const ids = await provider.enumerate(kind)
                    if (!Array.isArray(ids)) throw new Error()
                    if (ids.length > MAX_CANDIDATES) {
                        inventory.truncated = true
                        inventory.unavailable = true
                    }
                    for (const raw of ids.slice(0, MAX_CANDIDATES)) {
                        if (typeof raw !== "string" || raw.length > MAX_ID_LENGTH
                            || normalizeCredentialId(kind, raw) !== raw || inventory.ids[kind].has(raw)) throw new Error()
                        inventory.ids[kind].add(raw)
                    }
                }
                inventory.verified = !inventory.unavailable && (name !== "windows"
                    || options.createProvider === undefined || options.windowsInventoryComplete === true)
                if (name === "text" && configText && (configRevision === undefined || await readConfigProfileRevision(pin, "text", worktreeScope) !== configRevision)) {
                    inventory.verified = false
                    inventory.unavailable = true
                }
            } catch (error: unknown) {
                const category = inventoryErrorCategory(error)
                if (category === "too_large") inventory.truncated = true
                inventory.unavailable = true
                for (const kind of KINDS) inventory.ids[kind].clear()
                if (name === "text") {
                    try {
                        console.warn(`autocode: credential inventory ${name} failed: ${category}`)
                    } catch {}
                }
            }
        }
        if (worktreeScope === undefined && inventories.windows.split !== undefined && configRevision !== undefined
            && inventories.windows.split.configRevision !== configRevision) fail("stale_revision")
        if ((inventories.windows.split !== undefined || configText) && await loadPolicy() !== policy) fail("stale_revision")
        return { policy, sid, pin, order, inventories, configRevision }
    }

    async function readSplitWindows(
        kind: CredentialKind, id: string, pin: Readonly<WindowsProfilePin>, expected: Readonly<WindowsSplitExpectedRevisions>,
    ): Promise<CredentialReadResult> {
        if (await readConfigProfileRevision(pin, "native") !== expected.configRevision) fail("stale_revision")
        const metadata = await readWindowsMetadata(undefined, pin)
        const pair = await readWindowsCredentialPair(kind, id, pin)
        if (pair.status === "unavailable" || (pair.status === "found" ? pair.stamp : "missing") !== expected.nativeStamp
            || await readConfigProfileRevision(pin, "native") !== expected.configRevision) fail("stale_revision")
        await identity()
        return { status: "found", profile: { ...(metadata[kind]?.[id] ?? {}), ...(pair.status === "found" ? pair.pair : {}) } }
    }

    async function read(snapshotValue: Snapshot, provider: CredentialServiceProvider, kind: CredentialKind, id: string): Promise<Record<string, string> | undefined> {
        const inventory = snapshotValue.inventories[provider]
        if (provider === "windows" && inventory.split !== undefined) {
            const entry = inventory.split.profiles.find((item): boolean => item.kind === kind && item.id === id)
            if (entry === undefined) return undefined
            if (entry.status !== "complete" || snapshotValue.pin === undefined) fail("profile_drift")
            const expected = { configRevision: inventory.split.configRevision, nativeStamp: entry.nativeStamp }
            const result = options.windowsSplitRead
                ? await options.windowsSplitRead(kind, id, snapshotValue.pin, expected)
                : await readSplitWindows(kind, id, snapshotValue.pin, expected)
            if (result.status !== "found") fail("profile_drift")
            const fields = copyProfile(kind, result.profile)
            if (JSON.stringify(Object.keys(fields).sort()) !== JSON.stringify([...entry.fields].sort())) fail("profile_drift")
            return fields
        }
        if (inventory.unavailable || inventory.provider === undefined) fail("provider_unavailable")
        let result: Awaited<ReturnType<CredentialProvider["read"]>>
        try {
            result = await inventory.provider.read(kind, id)
        } catch {
            return fail("provider_unavailable")
        }
        if (result.status === "missing") {
            if (inventory.ids[kind].has(id)) fail("profile_drift")
            return undefined
        }
        if (result.status === "unavailable") fail("provider_unavailable")
        if (result.status !== "found" || !inventory.ids[kind].has(id)) fail("profile_drift")
        if (provider === "windows") {
            const stamp = options.createProvider !== undefined && options.getWindowsStamp !== undefined
                ? options.getWindowsStamp(result) : getWindowsProfileStamp(result)
            if (typeof stamp === "string" && /^[0-9A-F]{64}$/.exec(stamp)?.[0] === stamp) {
                inventory.stamps.set(`${kind}/${id}`, stamp)
            }
        }
        return copyProfile(kind, result.profile)
    }

    function revision(snapshotValue: Snapshot, provider: CredentialServiceProvider, kind: CredentialKind, id: string, fields: Record<string, string>): string {
        const entries = Object.keys(fields).sort().map((field: string): [string, string] => [field, fields[field]])
        return createHmac("sha256", key).update(JSON.stringify([kind, id, provider, snapshotValue.policy, snapshotValue.order, snapshotValue.sid ?? null,
            provider === "text" ? [worktreeScope?.worktree ?? null, snapshotValue.configRevision ?? null] : null,
            provider === "windows" ? snapshotValue.inventories.windows.split?.configRevision ?? null : null,
            provider === "windows" ? snapshotValue.inventories.windows.stamps.get(`${kind}/${id}`) ?? null : null,
            snapshotValue.pin?.authenticationId ?? null, entries])).digest("base64url")
    }

    function sameRevision(left: string, right: string): boolean {
        const first = Buffer.from(left, "utf8")
        const second = Buffer.from(right, "utf8")
        return first.length === second.length && timingSafeEqual(first, second)
    }

    function requireWindowsStamp(snapshotValue: Snapshot, request: Request): void {
        const inventory = snapshotValue.inventories.windows
        if (request.provider === "windows" && inventory.split === undefined
            && !inventory.stamps.has(`${request.kind}/${request.id}`)) fail("provider_unavailable")
    }

    function summary(snapshotValue: Snapshot, provider: CredentialServiceProvider, kind: CredentialKind, id: string, fields: Record<string, string>, unavailable: boolean, includeDbValues: boolean = false): CredentialProfileSummary {
        const configured: Record<string, boolean> = Object.create(null)
        for (const field of FIELDS[kind]) configured[field] = typeof fields[field] === "string" && fields[field].trim().length > 0
        const readOnly = !writable(provider)
        const result: CredentialProfileSummary = { kind, id, provider, readOnly, unavailable, configured }
        if (kind === "ssh" || kind === "db") {
            const values: NonNullable<CredentialProfileSummary["values"]> = {}
            const visible = kind === "ssh" ? ["host", "username", "port", "keyfile", "agent"] as const
                : ["username"] as const
            for (const field of visible) {
                if (fields[field] !== undefined) values[field] = fields[field]
            }
            if (kind === "db" && includeDbValues) {
                if (fields.connection !== undefined) values.connection = fields.connection
                if (provider === "text" && fields.password !== undefined) values.password = fields.password
            }
            result.values = values
        }
        if (!readOnly && !unavailable && usableProfile(kind, fields)) result.revision = revision(snapshotValue, provider, kind, id, fields)
        return result
    }

    async function target(snapshotValue: Snapshot, request: Request, update: boolean): Promise<Record<string, string> | undefined> {
        if (!snapshotValue.order.includes(request.provider)) fail("provider_not_allowed")
        let selected: CredentialServiceProvider | undefined
        let targetFields: Record<string, string> | undefined
        for (const provider of snapshotValue.order) {
            if (!snapshotValue.inventories[provider].verified) fail("provider_unavailable")
            const entry = snapshotValue.inventories[provider].split?.profiles.find(
                (item): boolean => item.kind === request.kind && item.id === request.id,
            )
            if (entry !== undefined && entry.status !== "complete") {
                if (!update) fail("duplicate_profile")
                fail(entry.status === "legacy-conflict" ? "profile_shadowed" : "profile_drift")
            }
            const fields = await read(snapshotValue, provider, request.kind, request.id)
            if (fields !== undefined) {
                selected ??= provider
                if (provider === request.provider) targetFields = fields
                if (!update) fail("duplicate_profile")
            }
        }
        if (update && targetFields === undefined) fail("profile_not_found")
        if (update && selected !== request.provider) fail("profile_shadowed")
        if (targetFields !== undefined && !usableProfile(request.kind, targetFields)) fail("profile_drift")
        return targetFields
    }

    async function checkConfiguredText(current: Snapshot, request: Request, previous: Record<string, string>, deleting: boolean): Promise<void> {
        const expected = current.configRevision
        if (expected === undefined) fail("provider_unavailable")
        let configured: unknown
        const inventory = current.inventories.text
        if (worktreeScope !== undefined) {
            configured = inventory.textConfig?.[request.kind]?.[request.id]
        } else if (platform === "win32") {
            if (current.pin === undefined || inventory.textConfig === undefined || inventory.legacyText === undefined) fail("provider_unavailable")
            configured = inventory.textConfig[request.kind]?.[request.id]
            const legacy = await inventory.legacyText.read(request.kind, request.id)
            if (legacy.status !== "missing") fail(legacy.status === "found" ? "profile_shadowed" : "provider_unavailable")
            await identity()
        } else {
            const file = await readSecureAutocodeConfig(resolveOpenCodePaths().globalAutocodeConfigPath)
            if (file.status !== "found") fail("profile_drift")
            configured = parseGlobalCredentialProfiles(file.contents).text?.[request.kind]?.[request.id]
        }
        if (await readConfigProfileRevision(current.pin, "text", worktreeScope) !== expected) fail("stale_revision")
        if (configured === undefined || !sameRevision(
            revision(current, "text", request.kind, request.id, previous),
            revision(current, "text", request.kind, request.id, copyProfile(request.kind, configured)),
        )) fail("profile_drift")
        if (deleting && worktreeScope === undefined && platform !== "win32") {
            const legacy = await readPlaintextCredentialStore()
            if (legacy.status === "found" && Object.hasOwn(legacy.store.profiles[request.kind] ?? {}, request.id)) fail("profile_shadowed")
        }
    }

    function linuxWriter(): LinuxSecretServiceWriter {
        return options.linuxWriter ?? createLinuxSecretServiceWriter()
    }

    function mutationFailure(error: unknown, update: boolean): never {
        if (error instanceof ServiceFailure) throw error
        if (error instanceof LinuxProfilePartialError) return fail("partial_write")
        if (error instanceof LinuxProfilePreconditionError) return fail(update ? "stale_revision" : "duplicate_profile")
        if (error instanceof ConfigProfileWriteError && error.reason === "changed") return fail("stale_revision")
        if (error instanceof PlaintextProfilePreconditionError) {
            return fail(error.reason === "drift" ? "profile_drift" : update ? "stale_revision" : "duplicate_profile")
        }
        return fail("write_failed")
    }

    function splitResult(result: WindowsSplitProvisionResult): void {
        switch (result.status) {
            case "written": return
            case "stale": return fail("stale_revision")
            case "legacy-conflict": return fail("profile_shadowed")
            case "rolled-back": return fail("rolled_back")
            case "partial": return fail("partial_write")
            case "unknown": return fail("unknown_write")
            case "failed": return fail("write_failed")
            default: return fail("unknown_write")
        }
    }

    async function list(): Promise<CredentialProfileList> {
        const current = await snapshot(true)
        const profiles: CredentialProfileSummary[] = []
        let count = 0
        let truncated = current.order.some((name): boolean => current.inventories[name].truncated)
        for (const kind of KINDS) {
            const ids = new Set<string>()
            for (const provider of current.order) for (const id of current.inventories[provider].ids[kind]) ids.add(id)
            for (const id of [...ids].sort()) {
                if (count++ >= MAX_CANDIDATES) {
                    truncated = true
                    break
                }
                let blocked = false
                for (const provider of current.order) {
                    if (current.inventories[provider].unavailable) {
                        blocked = true
                        continue
                    }
                    try {
                        const entry = current.inventories[provider].split?.profiles.find(
                            (item): boolean => item.kind === kind && item.id === id,
                        )
                        if (entry !== undefined && entry.status !== "complete") {
                            const configured: Record<string, boolean> = Object.create(null)
                            for (const field of FIELDS[kind]) configured[field] = entry.fields.includes(field)
                            profiles.push({ kind, id, provider, readOnly: true, unavailable: blocked, configured })
                            break
                        }
                        const fields = await read(current, provider, kind, id)
                        if (fields !== undefined) {
                            const row = summary(current, provider, kind, id, fields, blocked || !current.inventories[provider].verified, true)
                            if (provider === "text" && options.createProvider === undefined && !row.readOnly) {
                                try {
                                    await checkConfiguredText(current, { kind, id, provider, fields: {}, confirmPlaintext: false }, fields, true)
                                } catch {
                                    row.readOnly = true
                                    delete row.revision
                                }
                            }
                            profiles.push(row)
                            break
                        }
                        blocked ||= !current.inventories[provider].verified
                    } catch {
                        blocked = true
                        current.inventories[provider].unavailable = true
                    }
                }
            }
        }
        const providers = PROVIDERS.map((provider): CredentialProviderSummary => ({
            provider, supported: provider === "text" || (provider === "windows" && platform === "win32")
                || (provider === "linux" && platform === "linux"),
            readOnly: !writable(provider) || (provider === "text" && platform === "win32"
                && options.createProvider === undefined && !current.inventories[provider].verified),
            unavailable: current.inventories[provider].unavailable || !current.inventories[provider].verified,
            truncated: current.inventories[provider].truncated,
        }))
        const destination = createDestination(current)
        return { profiles, providers, truncated, policy: current.policy, ...(destination === undefined ? {} : { createDestination: destination }) }
    }

    async function mutate(input: unknown, update: boolean): Promise<CredentialProfileSummary> {
        let request: Request
        try {
            request = parseRequest(input, update)
        } catch (error: unknown) {
            if (error instanceof ServiceFailure) throw error
            return fail("invalid_request")
        }
        if (request.provider === "text" && !request.confirmPlaintext) fail("plaintext_confirmation_required")
        const current = await snapshot()
        if (!current.order.includes(request.provider)) fail("provider_not_allowed")
        if (!writable(request.provider)) fail("provider_unavailable")
        if (!update && request.expectedPolicy !== undefined && request.expectedPolicy !== current.policy) fail("stale_revision")
        if (!update && createDestination(current) !== request.provider) fail("provider_unavailable")
        const previous = await target(current, request, update)
        if (update) requireWindowsStamp(current, request)
        if (update && previous !== undefined && !sameRevision(request.revision ?? "", revision(current, request.provider, request.kind, request.id, previous))) {
            fail("stale_revision")
        }
        const fields: Record<string, string> = Object.assign(Object.create(null), previous ?? {})
        let changed = !update
        for (const [field, value] of Object.entries(request.fields)) {
            if (typeof value === "string") {
                fields[field] = value
            } else if (value.op === "clear" && Object.hasOwn(fields, field)) {
                delete fields[field]
                changed = true
            } else if (value.op === "set" && fields[field] !== value.value) {
                fields[field] = value.value
                changed = true
            }
        }
        if (!changed || !usableProfile(request.kind, fields)) fail("invalid_request")
        const rechecked = await snapshot()
        if (rechecked.policy !== current.policy || rechecked.sid !== current.sid
            || rechecked.pin?.authenticationId !== current.pin?.authenticationId
            || rechecked.configRevision !== current.configRevision) fail("stale_revision")
        if (!update && createDestination(rechecked) !== request.provider) fail("stale_revision")
        const latest = await target(rechecked, request, update)
        if (update) requireWindowsStamp(rechecked, request)
        if (update && (latest === undefined || previous === undefined
            || !sameRevision(revision(current, request.provider, request.kind, request.id, previous),
                revision(rechecked, request.provider, request.kind, request.id, latest)))) fail("stale_revision")
        let expectedStamp = "missing"
        if (request.provider === "windows" && update && rechecked.inventories.windows.split === undefined) {
            const key = `${request.kind}/${request.id}`
            const firstStamp = current.inventories.windows.stamps.get(key)
            const finalStamp = rechecked.inventories.windows.stamps.get(key)
            if (firstStamp === undefined || finalStamp === undefined) fail("provider_unavailable")
            if (!sameRevision(firstStamp, finalStamp)) fail("stale_revision")
            expectedStamp = firstStamp
        }
        try {
            if (request.provider === "windows") {
                if (rechecked.pin === undefined) fail("provider_unavailable")
                const split = rechecked.inventories.windows.split
                if (split !== undefined) {
                    const stamp = split.profiles.find((entry): boolean => entry.kind === request.kind && entry.id === request.id)?.nativeStamp ?? "missing"
                    const expected = { configRevision: split.configRevision, nativeStamp: stamp }
                    const write = options.windowsSplitSet ?? setGuardedWindowsSplitProfile
                    let result: WindowsSplitProvisionResult
                    try { result = await write(request.kind, request.id, fields, rechecked.pin, expected) } catch { return fail("unknown_write") }
                    splitResult(result)
                } else if (options.writeWindows !== undefined) {
                    await options.writeWindows(request.kind, request.id, fields, rechecked.pin, expectedStamp)
                } else {
                    if (options.createProvider !== undefined) fail("provider_unavailable")
                    await writeGuardedWindowsProfile(request.kind, request.id, fields as CredentialProfileInput<CredentialKind>, rechecked.pin, expectedStamp)
                }
            } else if (request.provider === "linux") {
                const guard = latest === undefined
                    ? { kind: request.kind, id: request.id, status: "missing" as const }
                    : { kind: request.kind, id: request.id, status: "found" as const, profile: latest }
                await linuxWriter().write(request.kind, request.id, fields, guard)
            } else if (options.createProvider === undefined) {
                if (rechecked.configRevision === undefined) fail("provider_unavailable")
                if (latest !== undefined) await checkConfiguredText(rechecked, request, latest, false)
                const outcome = await setConfigProfile({ provider: "text", kind: request.kind, id: request.id }, fields, rechecked.configRevision, rechecked.pin, worktreeScope)
                if (outcome.status === "drift") fail("partial_write")
            } else {
                const expected: CredentialWritePrecondition = latest === undefined ? { status: "missing" } : { status: "found", profile: latest }
                if (options.writePlaintextAtomic !== undefined) {
                    await options.writePlaintextAtomic(request.kind, request.id, fields, expected, rechecked.sid, rechecked.pin)
                } else if (platform === "win32") {
                    const provider = rechecked.inventories.text.provider
                    if (options.createProvider !== undefined || provider === undefined || rechecked.pin === undefined) fail("provider_unavailable")
                    await writePinnedWindowsPlaintextProfile(provider, request.kind, request.id, fields,
                        { kind: request.kind, id: request.id, ...expected }, rechecked.pin)
                } else {
                    await writePlaintextProfile(request.kind, request.id, fields, { expectedSid: rechecked.sid },
                        { kind: request.kind, id: request.id, ...expected })
                }
            }
        } catch (error: unknown) {
            return mutationFailure(error, update)
        }
        try {
            const verified = await snapshot()
            if (verified.policy !== rechecked.policy || verified.sid !== rechecked.sid
                || verified.pin?.authenticationId !== rechecked.pin?.authenticationId) fail("partial_write")
            const saved = await target(verified, request, true)
            if (request.provider === "windows" && !verified.inventories.windows.stamps.has(`${request.kind}/${request.id}`)) fail("partial_write")
            if (saved === undefined || !sameRevision(revision(verified, request.provider, request.kind, request.id, fields),
                revision(verified, request.provider, request.kind, request.id, saved))) fail("partial_write")
            return summary(verified, request.provider, request.kind, request.id, saved, false)
        } catch {
            return fail(rechecked.inventories.windows.split !== undefined && request.provider === "windows" ? "unknown_write" : "partial_write")
        }
    }

    async function remove(input: unknown): Promise<{ deleted: true }> {
        let request: Request
        try {
            const source = object(input, ["kind", "id", "provider", "revision", "confirm"])
            if (source.confirm === undefined || source.confirm === false) fail("confirmation_required")
            if (source.confirm !== true) fail("invalid_request")
            request = parseRequest({ ...source, fields: {} }, true)
        } catch (error: unknown) {
            if (error instanceof ServiceFailure) throw error
            return fail("invalid_request")
        }
        const current = await snapshot()
        if (!writable(request.provider)) fail("provider_unavailable")
        const previous = await target(current, request, true)
        requireWindowsStamp(current, request)
        if (previous === undefined || !sameRevision(request.revision ?? "", revision(current, request.provider, request.kind, request.id, previous))) {
            fail("stale_revision")
        }
        const rechecked = await snapshot()
        if (rechecked.policy !== current.policy || rechecked.sid !== current.sid
            || rechecked.pin?.authenticationId !== current.pin?.authenticationId
            || rechecked.configRevision !== current.configRevision) fail("stale_revision")
        const latest = await target(rechecked, request, true)
        requireWindowsStamp(rechecked, request)
        if (latest === undefined || !sameRevision(
            revision(current, request.provider, request.kind, request.id, previous),
            revision(rechecked, request.provider, request.kind, request.id, latest),
        )) fail("stale_revision")
        try {
            if (request.provider === "windows") {
                const split = rechecked.inventories.windows.split
                if (split !== undefined) {
                    if (rechecked.pin === undefined) fail("provider_unavailable")
                    const entry = split.profiles.find((item): boolean => item.kind === request.kind && item.id === request.id)
                    if (entry === undefined || entry.status !== "complete") fail("profile_drift")
                    const remove = options.windowsSplitDelete ?? deleteGuardedWindowsSplitProfile
                    let result: WindowsSplitProvisionResult
                    try {
                        result = await remove(request.kind, request.id, rechecked.pin,
                            { configRevision: split.configRevision, nativeStamp: entry.nativeStamp })
                    } catch { return fail("unknown_write") }
                    splitResult(result)
                } else {
                    const key = `${request.kind}/${request.id}`
                    const stamp = current.inventories.windows.stamps.get(key)
                    const finalStamp = rechecked.inventories.windows.stamps.get(key)
                    if (stamp === undefined || finalStamp === undefined || rechecked.pin === undefined) fail("provider_unavailable")
                    if (!sameRevision(stamp, finalStamp)) fail("stale_revision")
                    if (options.deleteWindows !== undefined) await options.deleteWindows(request.kind, request.id, rechecked.pin, stamp)
                    else {
                        if (options.createProvider !== undefined) fail("provider_unavailable")
                        await deleteGuardedWindowsProfile(request.kind, request.id, rechecked.pin, stamp)
                    }
                }
            } else if (request.provider === "linux") {
                await linuxWriter().delete(request.kind, request.id, { kind: request.kind, id: request.id, status: "found", profile: latest })
            } else if (options.createProvider === undefined) {
                if (rechecked.configRevision === undefined) fail("provider_unavailable")
                await checkConfiguredText(rechecked, request, latest, true)
                const outcome = await deleteConfigProfile({ provider: "text", kind: request.kind, id: request.id }, rechecked.configRevision, rechecked.pin, worktreeScope)
                if (outcome.status === "drift") fail("partial_write")
            } else {
                const expected: CredentialWritePrecondition = { status: "found", profile: latest }
                if (options.deletePlaintextAtomic !== undefined) {
                    await options.deletePlaintextAtomic(request.kind, request.id, expected, rechecked.sid, rechecked.pin)
                } else if (platform === "win32") {
                    const provider = rechecked.inventories.text.provider
                    if (options.createProvider !== undefined || provider === undefined || rechecked.pin === undefined) fail("provider_unavailable")
                    await deletePinnedWindowsPlaintextProfile(provider, request.kind, request.id,
                        { kind: request.kind, id: request.id, ...expected }, rechecked.pin)
                } else {
                    if (options.createProvider !== undefined) fail("provider_unavailable")
                    await deletePlaintextProfile(request.kind, request.id, { expectedSid: rechecked.sid },
                        { kind: request.kind, id: request.id, ...expected })
                }
            }
        } catch (error: unknown) {
            return mutationFailure(error, true)
        }
        try {
            const verified = await snapshot()
            if (verified.policy !== rechecked.policy || verified.sid !== rechecked.sid
                || verified.pin?.authenticationId !== rechecked.pin?.authenticationId
                || await read(verified, request.provider, request.kind, request.id) !== undefined) fail("partial_write")
        } catch {
            return fail(rechecked.inventories.windows.split !== undefined && request.provider === "windows" ? "unknown_write" : "partial_write")
        }
        return { deleted: true }
    }

    function enqueue(input: unknown, update: boolean): Promise<CredentialServiceResult<CredentialProfileSummary>> {
        const operation = mutationGate.then(async (): Promise<CredentialServiceResult<CredentialProfileSummary>> => {
            try {
                return { ok: true, data: await mutate(input, update) }
            } catch (error: unknown) {
                return failure(error, "provider_unavailable")
            }
        })
        mutationGate = operation.then((): void => {}, (): void => {})
        return operation
    }

    return {
        async listCredentialProfiles(): Promise<CredentialServiceResult<CredentialProfileList>> {
            try {
                return { ok: true, data: await list() }
            } catch (error: unknown) {
                return failure(error, "provider_unavailable")
            }
        },
        createCredentialProfile(input: unknown): Promise<CredentialServiceResult<CredentialProfileSummary>> {
            return enqueue(input, false)
        },
        updateCredentialProfile(input: unknown): Promise<CredentialServiceResult<CredentialProfileSummary>> {
            return enqueue(input, true)
        },
        deleteCredentialProfile(input: unknown): Promise<CredentialServiceResult<{ deleted: true }>> {
            const operation = mutationGate.then(async (): Promise<CredentialServiceResult<{ deleted: true }>> => {
                try {
                    return { ok: true, data: await remove(input) }
                } catch (error: unknown) {
                    return failure(error, "provider_unavailable")
                }
            })
            mutationGate = operation.then((): void => {}, (): void => {})
            return operation
        },
    }
}

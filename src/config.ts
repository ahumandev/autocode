import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Buffer } from "node:buffer"
import { createHmac, randomBytes } from "node:crypto"

import defaultAutocodeConfig from "./default-autocode.jsonc" with { type: "json" }
import { resolveOpenCodePaths } from "./utils/paths"
import type { PermissionRule } from "./utils/permissions"
import { CREDENTIAL_PROVIDER_POLICIES, isCredentialProviderPolicy, type CredentialPolicy } from "./credentials/types"
import { validateCredentialConfigBranches, type CredentialConfigBranches } from "./credentials/config-profiles"

const MODEL_TIERS = ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"] as const
const PERMISSION_ACTIONS = ["ask", "allow", "deny"] as const
const SANDBOX_SYNC_METHODS = ["auto", "overlayfs", "reflink", "copy"] as const
const defaultCredentialProvider: unknown = defaultAutocodeConfig.autocode.credentials.provider
if (!isCredentialProviderPolicy(defaultCredentialProvider)) throw new Error("autocode: invalid bundled default credentials provider")
export const DEFAULT_CREDENTIAL_PROVIDER = defaultCredentialProvider

export type ModelTier = (typeof MODEL_TIERS)[number]
export type TierConfig = { model?: string; variant?: string }
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number]
export type ExternalDirectoryRules = Record<string, PermissionAction>
export type SandboxSyncMethod = (typeof SANDBOX_SYNC_METHODS)[number]
export type AutocodeSandboxConfig = {
    sync_method?: SandboxSyncMethod
    distro_cache_path?: string
    distro_expire?: string | number
}
export type AutocodeMemoryConfig = { directory: string }
export type AutocodeSessionConfig = { create_url: string }

export type AutocodeConfig = {
    tiers: Partial<Record<ModelTier, TierConfig>>
    externalDirectories: ExternalDirectoryRules
    externalDirectoryPermissions: PermissionRule[]
    sandbox: AutocodeSandboxConfig
    memory: AutocodeMemoryConfig
    session: AutocodeSessionConfig
    credentials: CredentialPolicy
}
export type AutocodeConfigRole = "global" | "worktree" | "intermediate" | "active"
export type AutocodeConfigCandidate = {
    path: string
    scopeRoot: string
    roles: AutocodeConfigRole[]
    kind: "autocode"
}
export type AutocodeConfigCandidateDetail = AutocodeConfigCandidate & (
    | { state: "missing" }
    | { state: "unreadable"; validity?: "valid" | "invalid"; revision?: string; credentialProvider?: CredentialPolicy["provider"] }
    | { state: "invalid"; bytes: Buffer; raw: string; document?: unknown }
    | { state: "valid"; bytes: Buffer; raw: string; document: unknown }
)
export type AutocodeConfigOrigin = { file: string; path: (string | number)[] }
export type AutocodeConfigTraceEvent = {
    target: (string | number)[]
    action: "set" | "clear" | "replace" | "append" | "ignored"
    origin?: AutocodeConfigOrigin
    cause?: AutocodeConfigOrigin
    permission?: { resource: string; effect: PermissionAction }
}
export type AutocodeTierResolution = {
    selectedProvider?: string
    selectedProviderOrigin?: AutocodeConfigOrigin
    providerTiers: Record<string, Partial<Record<ModelTier, TierConfig>>>
}
export type AutocodeConfigDetails = {
    config?: AutocodeConfig
    candidates: AutocodeConfigCandidateDetail[]
    trace: AutocodeConfigTraceEvent[]
    tierResolution?: AutocodeTierResolution
    selectableProviders?: Record<string, string[]>
    failure?: { kind: "invalid" | "unreadable"; file: string }
}

export interface ConfigFileSystem {
    readFileSync(path: string, encoding: "utf-8"): string
    ensureFileSync(path: string, contents: string): void
}

const defaultFs: ConfigFileSystem = {
    readFileSync: (path, encoding) => readFileSync(path, encoding),
    ensureFileSync(path, contents) {
        if (existsSync(path)) {
            return
        }

        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, contents)
    },
}

const DEFAULT_AUTOCODE_CONFIG = `${JSON.stringify(defaultAutocodeConfig, null, 4)}\n`
const REVISION_SECRET = randomBytes(32)

export function settingsRevision(file: string, bytes: Uint8Array | null): string {
    const path = resolve(file)
    const normalized = process.platform === "win32" ? path.toLowerCase() : path
    const hash = createHmac("sha256", REVISION_SECRET).update("revision\0")
        .update(JSON.stringify(normalized)).update("\0")
    if (bytes === null) hash.update("missing")
    else hash.update("present\0").update(bytes)
    return hash.digest("base64url")
}

type AutocodeJsoncNew = {
    autocode?: {
        tier?: unknown
        tiers?: Record<string, unknown>
        sandbox?: unknown
        memory?: unknown
        session?: unknown
        credentials?: unknown
    }
    permissions?: unknown
}

type ParsedAutocodeConfig = {
    tier?: string
    tiers?: Record<string, unknown>
    externalDirectories?: ExternalDirectoryRules
    externalDirectoryPermissions?: PermissionRule[]
    sandbox?: AutocodeSandboxConfig
    memory?: AutocodeMemoryConfig
    session?: AutocodeSessionConfig
    credentials?: CredentialPolicy
}

function stripJsoncComments(raw: string): string {
    // Remove single-line (//) and block (/* */) comments outside strings
    // https://www.rfc-editor.org/rfc/rfc8259 — minimal JSONC stripper
    let result = ""
    let i = 0
    while (i < raw.length) {
        if (raw[i] === '"') {
            // string literal: copy until closing unescaped quote
            result += raw[i++]
            while (i < raw.length) {
                const ch = raw[i]
                result += ch
                if (ch === "\\" && i + 1 < raw.length) {
                    i++
                    result += raw[i]
                } else if (ch === '"') {
                    break
                }
                i++
            }
            i++
            continue
        }
        if (raw[i] === "/" && raw[i + 1] === "/") {
            // line comment
            while (i < raw.length && raw[i] !== "\n") i++
            continue
        }
        if (raw[i] === "/" && raw[i + 1] === "*") {
            // block comment
            i += 2
            while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++
            i += 2
            continue
        }
        result += raw[i++]
    }
    let cleaned = ""
    let inString = false
    let escaped = false
    for (let index = 0; index < result.length; index++) {
        const ch = result[index]
        if (inString) {
            cleaned += ch
            if (escaped) escaped = false
            else if (ch === "\\") escaped = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') inString = true
        if (ch === ",") {
            let next = index + 1
            while (next < result.length && /\s/.test(result[next])) next++
            if (result[next] === "}" || result[next] === "]") continue
        }
        cleaned += ch
    }
    return cleaned
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasPrivateCredentialData(document: unknown): boolean {
    const root = isRecord(document) ? document : undefined
    const ac = isRecord(root?.autocode) ? root.autocode : undefined
    return [root?.credentials, ac?.credentials].some((value): boolean => {
        if (value === undefined) return false
        return !isRecord(value) || Object.keys(value).some((key): boolean => key !== "provider")
            || (Object.hasOwn(value, "provider") && !isCredentialProviderPolicy(value.provider))
    })
}

function canExposeInvalidConfig(raw: string, bytes: Buffer): boolean {
    // Escapes can hide credential keys, so ambiguous invalid documents stay private.
    return !/\\|credent|password|authorization|keypass|secret|token/i.test(raw)
        && bytes.equals(Buffer.from(raw, "utf8"))
}

export function inspectCredentialProfilePresence(raw: string): "present" | "absent" | "invalid" {
    try {
        const document: unknown = JSON.parse(stripJsoncComments(raw))
        const root = isRecord(document) ? document : undefined
        const ac = isRecord(root?.autocode) ? root.autocode : undefined
        return [root?.credentials, ac?.credentials].some((value): boolean =>
            isRecord(value) && ["text", "windows", "linux"].some((key): boolean => Object.hasOwn(value, key)))
            ? "present" : "absent"
    } catch {
        return "invalid"
    }
}

export function mayContainCredentialProfiles(raw: string): boolean {
    return inspectCredentialProfilePresence(raw) !== "absent"
}

function collectTiers(value: unknown): Partial<Record<ModelTier, TierConfig>> | undefined {
    if (!isRecord(value)) return undefined

    const result: Partial<Record<ModelTier, TierConfig>> = {}
    for (const tier of MODEL_TIERS) {
        const config = value[tier]
        if (isRecord(config)) result[tier] = config as TierConfig
    }

    return Object.keys(result).length > 0 ? result : undefined
}

export function collectExternalDirectories(value: unknown): ExternalDirectoryRules | undefined {
    const result: ExternalDirectoryRules = {}
    for (const rule of collectExternalDirectoryPermissions(value)) {
        if (rule.resource in result) delete result[rule.resource]
        result[rule.resource] = rule.effect
    }

    return Object.keys(result).length > 0 ? result : undefined
}

export function collectExternalDirectoryPermissions(value: unknown): PermissionRule[] {
    if (!Array.isArray(value)) return []
    return value.filter((rule): rule is PermissionRule => isRecord(rule)
        && rule.action === "external_directory" && typeof rule.resource === "string"
        && PERMISSION_ACTIONS.includes(rule.effect as PermissionAction))
}

function collectSandboxConfig(value: unknown): AutocodeSandboxConfig | undefined {
    if (!isRecord(value)) return undefined
    const result: AutocodeSandboxConfig = {}
    if (typeof value.sync_method === "string" && SANDBOX_SYNC_METHODS.includes(value.sync_method as SandboxSyncMethod)) {
        result.sync_method = value.sync_method as SandboxSyncMethod
    }
    if (isRecord(value.distro)) {
        if (typeof value.distro.cache_path === "string") result.distro_cache_path = value.distro.cache_path
        if (typeof value.distro.expire === "string" || typeof value.distro.expire === "number") result.distro_expire = value.distro.expire
    }
    return Object.keys(result).length > 0 ? result : undefined
}

function collectMemoryConfig(value: unknown): AutocodeMemoryConfig | undefined {
    if (!isRecord(value) || typeof value.directory !== "string" || !value.directory.trim()) return undefined
    return { directory: value.directory }
}

function collectSessionConfig(value: unknown): AutocodeSessionConfig | undefined {
    if (!isRecord(value) || typeof value.create_url !== "string" || !value.create_url.trim()) return undefined
    return { create_url: value.create_url }
}

export function mergeExternalDirectoryRules(base: ExternalDirectoryRules, next: ExternalDirectoryRules): ExternalDirectoryRules {
    const merged: ExternalDirectoryRules = { ...base }

    for (const [pattern, action] of Object.entries(next)) {
        if (pattern in merged) {
            delete merged[pattern]
        }

        merged[pattern] = action
    }

    return merged
}

function collectCredentialPolicy(value: unknown, allowBranches: boolean = false): CredentialPolicy {
    if (value === undefined) return { provider: DEFAULT_CREDENTIAL_PROVIDER }
    if (isRecord(value) && Object.keys(value).every((key: string): boolean =>
        key === "provider" || (allowBranches && (key === "text" || key === "windows" || key === "linux")))) {
        const provider = Object.hasOwn(value, "provider") ? value.provider : DEFAULT_CREDENTIAL_PROVIDER
        if (isCredentialProviderPolicy(provider)) {
            try {
                if (allowBranches) validateCredentialConfigBranches(Object.fromEntries(
                    Object.entries(value).filter(([key]): boolean => key !== "provider"),
                ))
                return { provider }
            } catch {
                // Credential values must not appear in configuration errors.
            }
        }
    }

    throw new Error(`autocode: invalid global autocode.jsonc credentials policy; supported autocode.credentials.provider values: ${CREDENTIAL_PROVIDER_POLICIES.join(", ")}`)
}

export function validateGlobalCredentialDocument(document: unknown): CredentialPolicy {
    const root = isRecord(document) ? document : undefined
    const ac = isRecord(root?.autocode) ? root.autocode : undefined
    if (ac && Object.hasOwn(ac, "credentials")) return collectCredentialPolicy(ac.credentials, true)
    return collectCredentialPolicy(root && Object.hasOwn(root, "credentials") ? root.credentials : undefined)
}

export function parseGlobalCredentialProfiles(raw: string): CredentialConfigBranches {
    try {
        const document: unknown = JSON.parse(stripJsoncComments(raw))
        validateGlobalCredentialDocument(document)
        const root = isRecord(document) ? document : undefined
        const ac = isRecord(root?.autocode) ? root.autocode : undefined
        const credentials = isRecord(ac?.credentials) ? ac.credentials : {}
        return validateCredentialConfigBranches(Object.fromEntries(
            Object.entries(credentials).filter(([key]): boolean => key !== "provider"),
        ))
    } catch {
        throw new Error("autocode: invalid global credential configuration")
    }
}

function parseAutocodeConfig(raw: string, path: string, parseCredentials: boolean = false): ParsedAutocodeConfig {
    let parsed: AutocodeJsoncNew
    try {
        parsed = JSON.parse(stripJsoncComments(raw))
    } catch {
        throw new Error(`autocode: malformed JSONC in ${path}: invalid JSON syntax`)
    }
    const ac = parsed?.autocode
    const credentials = parseCredentials ? validateGlobalCredentialDocument(parsed) : undefined
    const externalDirectories = collectExternalDirectories(parsed.permissions)
    const externalDirectoryPermissions = collectExternalDirectoryPermissions(parsed.permissions)
    const sandbox = collectSandboxConfig(ac?.sandbox)
    const memory = collectMemoryConfig(ac?.memory)
    const session = collectSessionConfig(ac?.session)

    if (!ac) return { externalDirectories, externalDirectoryPermissions, sandbox, memory, session, credentials }

    if (isRecord(ac.tiers)) {
        return {
            tier: typeof ac.tier === "string" ? ac.tier : undefined,
            tiers: ac.tiers,
            externalDirectories,
            externalDirectoryPermissions,
            sandbox,
            memory,
            session,
            credentials,
        }
    }

    if (typeof ac.tier === "string") {
        return { tier: ac.tier, externalDirectories, externalDirectoryPermissions, sandbox, memory, session, credentials }
    }

    return { externalDirectories, externalDirectoryPermissions, sandbox, memory, session, credentials }
}

function parseLocalCredentialPolicy(raw: string): CredentialPolicy | undefined {
    const document: unknown = JSON.parse(stripJsoncComments(raw))
    const root = isRecord(document) ? document : undefined
    const ac = isRecord(root?.autocode) ? root.autocode : undefined
    const source = ac && Object.hasOwn(ac, "credentials") ? ac.credentials : root?.credentials
    if (source === undefined) return undefined
    const policy = validateGlobalCredentialDocument(document)
    return isRecord(source) && Object.hasOwn(source, "provider") ? policy : undefined
}

function addCandidate(candidates: string[], path: string): void {
    if (!candidates.includes(path)) {
        candidates.push(path)
    }
}

function collectExactLocalConfigCandidates(worktree: string, directory: string): string[] {
    const candidates: string[] = []

    addCandidate(candidates, join(worktree, ".opencode", "autocode.jsonc"))
    if (directory !== worktree) {
        addCandidate(candidates, join(directory, ".opencode", "autocode.jsonc"))
    }

    return candidates
}

function collectLocalConfigCandidates(worktree: string, directory: string): string[] {
    if (!isAbsolute(worktree) || !isAbsolute(directory)) {
        return collectExactLocalConfigCandidates(worktree, directory)
    }

    const candidates: string[] = []
    const resolvedWorktree = resolve(worktree)
    const resolvedDirectory = resolve(directory)
    const relativeDirectory = relative(resolvedWorktree, resolvedDirectory)

    addCandidate(candidates, join(resolvedWorktree, ".opencode", "autocode.jsonc"))

    if (relativeDirectory === "") {
        return candidates
    }

    if (relativeDirectory.startsWith(`..${sep}`) || relativeDirectory === ".." || isAbsolute(relativeDirectory)) {
        return collectExactLocalConfigCandidates(worktree, directory)
    }

    let current = resolvedWorktree
    for (const part of relativeDirectory.split(sep)) {
        current = join(current, part)
        addCandidate(candidates, join(current, ".opencode", "autocode.jsonc"))
    }

    return candidates
}

function collectLocalOpencodeConfigCandidates(worktree: string, directory: string): string[][] {
    return collectLocalConfigCandidates(worktree, directory).map((path) => {
        const configDirectory = dirname(dirname(path))
        return [join(configDirectory, "opencode.jsonc"), join(configDirectory, "opencode.json")]
    })
}

type ConfigCandidateGroup = { paths: string[]; editable?: AutocodeConfigCandidate }

export type AutocodeConfigContext =
    | { worktree: string; directory: string }
    | { worktree?: null | undefined; directory?: null | undefined }

function configCoordinates(context: AutocodeConfigContext): [string, string] | undefined {
    if ((context.worktree === null || context.worktree === undefined)
        && (context.directory === null || context.directory === undefined)) return undefined
    if (typeof context.worktree === "string" && typeof context.directory === "string") return [context.worktree, context.directory]
    throw new Error("Invalid config context")
}

function configCandidateGroups(worktree: string | undefined, directory: string | undefined): ConfigCandidateGroup[] {
    const globalRoot = resolveOpenCodePaths().globalConfigRoot
    if (worktree === undefined && !isAbsolute(globalRoot)) throw new Error("Invalid global config root")
    const globalPath = join(globalRoot, "autocode.jsonc")
    const localPaths = worktree !== undefined && directory !== undefined ? collectLocalConfigCandidates(worktree, directory) : []
    const globalAbsolute = resolve(globalPath)
    const worktreeAbsolute = worktree === undefined ? undefined : resolve(worktree)
    const directoryAbsolute = directory === undefined ? undefined : resolve(directory)
    const editable = (path: string, global: boolean): AutocodeConfigCandidate => {
        const absolute = resolve(path)
        const root = resolve(dirname(dirname(path)))
        const roles: AutocodeConfigRole[] = []
        if (absolute === globalAbsolute) roles.push("global")
        if (worktree !== undefined && root === worktreeAbsolute && (!global || absolute === resolve(join(worktree, ".opencode", "autocode.jsonc")))) roles.push("worktree")
        if (directory !== undefined && root === directoryAbsolute && (!global || absolute === resolve(join(directory, ".opencode", "autocode.jsonc")))) roles.push("active")
        if (!global && !roles.includes("worktree") && !roles.includes("active")) roles.push("intermediate")
        return { path: absolute, scopeRoot: global ? resolve(globalRoot) : root, roles, kind: "autocode" }
    }
    return [
        { paths: [join(globalRoot, "opencode.jsonc"), join(globalRoot, "opencode.json")] },
        { paths: [globalPath], editable: editable(globalPath, true) },
        ...(worktree !== undefined && directory !== undefined ? collectLocalOpencodeConfigCandidates(worktree, directory) : []).map((paths) => ({ paths })),
        ...localPaths.map((path) => ({ paths: [path], editable: editable(path, false) })),
    ]
}

export function enumerateAutocodeConfigCandidates(context: AutocodeConfigContext): AutocodeConfigCandidate[] {
    const coordinates = configCoordinates(context)
    return configCandidateGroups(coordinates?.[0], coordinates?.[1])
        .flatMap((group) => group.editable ? [group.editable] : [])
}

function readFirstConfig(fs: ConfigFileSystem, paths: readonly string[]): { path: string, raw: string } | undefined {
    for (const path of paths) {
        try {
            return { path, raw: fs.readFileSync(path, "utf-8") }
        } catch {
        }
    }
    return undefined
}

function mergeTiers(
    base: Partial<Record<ModelTier, TierConfig>>,
    next: Partial<Record<ModelTier, TierConfig>>,
): Partial<Record<ModelTier, TierConfig>> {
    const merged = { ...base }
    for (const tier of MODEL_TIERS) {
        if (next[tier]) merged[tier] = { ...merged[tier], ...next[tier] }
    }
    return merged
}

function mergeProviderTiers(
    base: Record<string, Partial<Record<ModelTier, TierConfig>>>,
    availableTiers: Record<string, unknown>,
): Record<string, Partial<Record<ModelTier, TierConfig>>> {
    const merged = { ...base }
    for (const [provider, value] of Object.entries(availableTiers)) {
        const providerTiers = collectTiers(value)
        if (providerTiers) merged[provider] = mergeTiers(merged[provider] ?? {}, providerTiers)
    }
    return merged
}

type ProviderOrigins = Record<string, Partial<Record<ModelTier, Partial<Record<"model" | "variant", AutocodeConfigOrigin>>>>>
type TraceRecorder = (target: (string | number)[], action: AutocodeConfigTraceEvent["action"], source?: AutocodeConfigOrigin, cause?: AutocodeConfigOrigin, permission?: AutocodeConfigTraceEvent["permission"]) => void

function traceDirectTiers(tiers: Partial<Record<ModelTier, TierConfig>>, file: string, record: TraceRecorder): void {
    for (const tier of MODEL_TIERS) {
        const value = tiers[tier]
        if (!value) continue
        for (const field of ["model", "variant"] as const) {
            if (Object.hasOwn(value, field)) {
                record(["tiers", tier, field], "set", { file: resolve(file), path: ["autocode", "tiers", tier, field] })
            }
        }
    }
}

function traceSelectedTiers(
    provider: string,
    tiers: Partial<Record<ModelTier, TierConfig>>,
    origins: ProviderOrigins,
    cause: AutocodeConfigOrigin,
    record: TraceRecorder,
): void {
    for (const tier of MODEL_TIERS) {
        const value = tiers[tier]
        if (!value) continue
        for (const field of ["model", "variant"] as const) {
            record(["tiers", tier, field], Object.hasOwn(value, field) ? "replace" : "clear", origins[provider]?.[tier]?.[field], cause)
        }
    }
}

export async function loadAutocodeConfig(
    worktree: string,
    directory: string,
    fs: ConfigFileSystem = defaultFs,
): Promise<AutocodeConfig> {
    const result = await resolveAutocodeConfig(worktree, directory, fs)
    return result.config as AutocodeConfig
}

export async function loadAutocodeConfigDetails(
    context: AutocodeConfigContext,
    detailedFs: Pick<typeof import("node:fs"), "existsSync" | "readFileSync"> = { existsSync, readFileSync },
): Promise<AutocodeConfigDetails> {
    const coordinates = configCoordinates(context)
    return resolveAutocodeConfig(coordinates?.[0], coordinates?.[1], defaultFs, true, detailedFs)
}

async function resolveAutocodeConfig(
    worktree: string | undefined,
    directory: string | undefined,
    fs: ConfigFileSystem,
    detailed: boolean = false,
    detailedFs: Pick<typeof import("node:fs"), "existsSync" | "readFileSync"> = { existsSync, readFileSync },
): Promise<AutocodeConfigDetails> {
    const globalConfigDirectory = resolveOpenCodePaths().globalConfigRoot
    const globalConfigPath = join(globalConfigDirectory, "autocode.jsonc")
    const groups = configCandidateGroups(worktree, directory)
    const candidates: AutocodeConfigCandidateDetail[] = []
    const trace: AutocodeConfigTraceEvent[] = []
    let failure: AutocodeConfigDetails["failure"]

    // global defaults
    const globalExisted = detailedFs.existsSync(globalConfigPath)
    if (!detailed) {
        fs.ensureFileSync(globalConfigPath, DEFAULT_AUTOCODE_CONFIG)
    }

    let tiers: Partial<Record<ModelTier, TierConfig>> = {}
    let providerTiers: Record<string, Partial<Record<ModelTier, TierConfig>>> = {}
    let selectedProvider: string | undefined
    let selectedProviderOrigin: AutocodeConfigOrigin | undefined
    let externalDirectories: ExternalDirectoryRules = {}
    const externalDirectoryPermissions: PermissionRule[] = []
    let sandbox: AutocodeSandboxConfig = {}
    let memory: AutocodeMemoryConfig = { ...defaultAutocodeConfig.autocode.memory }
    let session: AutocodeSessionConfig = { ...defaultAutocodeConfig.autocode.session }
    let credentials: CredentialPolicy = { provider: DEFAULT_CREDENTIAL_PROVIDER }
    const selectableProviders: Record<string, string[]> = Object.create(null) as Record<string, string[]>
    const hasModel = (mapping: Partial<Record<ModelTier, TierConfig>>): boolean => MODEL_TIERS.some((tier): boolean => {
        const model = mapping[tier]?.model
        if (typeof model !== "string") return false
        const separator = model.indexOf("/")
        return separator > 0 && !!model.slice(0, separator).trim() && !!model.slice(separator + 1).trim()
    })
    const captureSelectableProviders = (file: string): void => {
        selectableProviders[resolve(file)] = Object.entries(providerTiers)
            .filter(([, mapping]): boolean => hasModel(mapping))
            .map(([name]): string => name)
    }
    const providerOrigins: ProviderOrigins = Object.create(null) as ProviderOrigins
    const origin = (file: string, ...path: (string | number)[]): AutocodeConfigOrigin => ({ file: resolve(file), path })
    let synthetic = false
    const record: TraceRecorder = (target, action, source, cause, permission): void => {
        if (detailed && !synthetic) trace.push({ target, action, ...(source ? { origin: source } : {}), ...(cause ? { cause } : {}), ...(permission ? { permission } : {}) })
    }
    const defaultGroup: ConfigCandidateGroup = { paths: [] }
    for (const group of [defaultGroup, ...groups]) {
        synthetic = group === defaultGroup
        let config: { path: string; raw: string } | undefined
        let bytes: Buffer | undefined
        if (synthetic) {
            config = { path: "default-autocode.jsonc", raw: DEFAULT_AUTOCODE_CONFIG }
        } else if (detailed && group.editable) {
            try {
                bytes = detailedFs.readFileSync(group.paths[0])
                config = { path: group.paths[0], raw: bytes.toString("utf8") }
            } catch (error) {
                const missing = isRecord(error) && error.code === "ENOENT"
                candidates.push({ ...group.editable, state: missing ? "missing" : "unreadable" })
                if (missing && !globalExisted && group.editable.path === resolve(globalConfigPath)) {
                    config = { path: group.paths[0], raw: DEFAULT_AUTOCODE_CONFIG }
                    synthetic = true
                }
            }
        } else {
            config = readFirstConfig(fs, group.paths)
        }
        if (!config) {
            if (detailed && group.editable) captureSelectableProviders(group.editable.path)
            continue
        }
        if (!synthetic && group.editable && inspectCredentialProfilePresence(config.raw) === "present") {
            try {
                if ((!detailed && fs !== defaultFs) || (detailed && detailedFs.readFileSync !== readFileSync)) {
                    throw new Error("Secure configuration read unavailable")
                }
                const { readSecureAutocodeConfig } = await import("./credentials/plaintext")
                const secure = await readSecureAutocodeConfig(config.path)
                if (secure.status !== "found") throw new Error("Secure configuration read unavailable")
                config = { path: config.path, raw: secure.contents }
                if (detailed) bytes = Buffer.from(secure.contents, "utf8")
            } catch {
                if (!detailed) throw new Error("autocode: global configuration is not securely readable")
                candidates.push({ ...group.editable, state: "unreadable" })
                failure ??= { kind: "unreadable", file: resolve(config.path) }
                continue
            }
        }
        let document: unknown
        let documentParsed = false
        let parsed: ParsedAutocodeConfig
        try {
            if (detailed) {
                document = JSON.parse(stripJsoncComments(config.raw))
                documentParsed = true
            }
            parsed = parseAutocodeConfig(config.raw, config.path, synthetic || config.path === globalConfigPath)
            if (!synthetic && group.editable && !group.editable.roles.includes("global")) {
                parsed.credentials = parseLocalCredentialPolicy(config.raw)
            }
            if (detailed && group.editable && !synthetic) {
                const root = isRecord(document) ? document : undefined
                const ac = isRecord(root?.autocode) ? root.autocode : undefined
                const policy = ac && Object.hasOwn(ac, "credentials") ? ac.credentials : root?.credentials
                const provider = isRecord(policy) ? policy.provider : undefined
                candidates.push(hasPrivateCredentialData(document)
                    ? { ...group.editable, state: "unreadable",
                        ...(isCredentialProviderPolicy(provider) ? { credentialProvider: provider } : {}),
                        ...(group.editable.roles.includes("global")
                        && inspectCredentialProfilePresence(config.raw) === "absent" && bytes
                        ? { validity: "valid" as const, revision: settingsRevision(group.editable.path, bytes) } : {}) }
                    : { ...group.editable, state: "valid", bytes: bytes as Buffer, raw: config.raw, document })
            }
        } catch (error) {
            if (!detailed) throw error
            if (group.editable && !synthetic) {
                candidates.push(bytes && canExposeInvalidConfig(config.raw, bytes)
                    ? { ...group.editable, state: "invalid", bytes, raw: config.raw, ...(documentParsed ? { document } : {}) }
                    : { ...group.editable, state: "unreadable", ...(group.editable.roles.includes("global") && bytes
                        ? { validity: "invalid" as const, revision: settingsRevision(group.editable.path, bytes) } : {}) })
            }
            failure ??= { kind: "invalid", file: resolve(config.path) }
            continue
        }
        if (failure) continue
        // Provider definitions merge field-wise; selecting one replaces each defined tier.
        const doc = isRecord(document) ? document : undefined
        const ac = isRecord(doc?.autocode) ? doc.autocode : undefined
        if (parsed.credentials) {
            credentials = parsed.credentials
            const nestedCredentials = ac && Object.hasOwn(ac, "credentials")
            const policy = nestedCredentials ? ac.credentials : doc?.credentials
            const policyPath = nestedCredentials ? ["autocode", "credentials"] : ["credentials"]
            if (isRecord(policy) && Object.hasOwn(policy, "provider")) {
                record(["credentials", "provider"], "set", origin(config.path, ...policyPath, "provider"))
            } else if (detailed) {
                record(["credentials", "provider"], "clear", undefined, origin(config.path, ...policyPath))
            }
        }
        if (parsed.tiers) {
            const directTiers = collectTiers(parsed.tiers) ?? {}
            providerTiers = mergeProviderTiers(providerTiers, parsed.tiers)
            if (detailed && !synthetic) {
                for (const [provider, value] of Object.entries(parsed.tiers)) {
                    const providerTier = collectTiers(value)
                    if (!providerTier) continue
                    const providerOrigin = providerOrigins[provider] ??= {}
                    for (const tier of MODEL_TIERS) {
                        const entry = providerTier[tier]
                        if (!entry) continue
                        const tierOrigin = providerOrigin[tier] ??= {}
                        for (const field of ["model", "variant"] as const) {
                            if (Object.hasOwn(entry, field)) {
                                tierOrigin[field] = origin(config.path, "autocode", "tiers", provider, tier, field)
                                record(["providers", provider, tier, field], "set", tierOrigin[field])
                            }
                        }
                    }
                }
            }

            if (parsed.tier) {
                const selectedTiers = providerTiers[parsed.tier]
                if (selectedTiers) {
                    selectedProvider = parsed.tier
                    if (detailed && !synthetic) selectedProviderOrigin = origin(config.path, "autocode", "tier")
                    tiers = { ...tiers, ...selectedTiers }
                    record(["selectedProvider"], "set", origin(config.path, "autocode", "tier"))
                    if (detailed) traceSelectedTiers(parsed.tier, selectedTiers, providerOrigins, origin(config.path, "autocode", "tier"), record)
                } else {
                    tiers = mergeTiers(tiers, directTiers)
                    if (detailed) traceDirectTiers(directTiers, config.path, record)
                }
            } else {
                tiers = mergeTiers(tiers, directTiers)
                if (detailed) traceDirectTiers(directTiers, config.path, record)
                if (selectedProvider && collectTiers(parsed.tiers[selectedProvider])) {
                    tiers = { ...tiers, ...providerTiers[selectedProvider] }
                    if (detailed) traceSelectedTiers(selectedProvider, providerTiers[selectedProvider], providerOrigins, origin(config.path, "autocode", "tiers", selectedProvider), record)
                }
            }
        } else if (parsed.tier) {
            const selectedTiers = providerTiers[parsed.tier]
            if (selectedTiers) {
                selectedProvider = parsed.tier
                if (detailed && !synthetic) selectedProviderOrigin = origin(config.path, "autocode", "tier")
                tiers = { ...tiers, ...selectedTiers }
                record(["selectedProvider"], "set", origin(config.path, "autocode", "tier"))
                if (detailed) traceSelectedTiers(parsed.tier, selectedTiers, providerOrigins, origin(config.path, "autocode", "tier"), record)
            }
        }
        if (typeof ac?.tier === "string") record(["tier"], parsed.tier && providerTiers[parsed.tier] ? "set" : "ignored", origin(config.path, "autocode", "tier"))
        if (parsed.externalDirectories) {
            externalDirectories = mergeExternalDirectoryRules(externalDirectories, parsed.externalDirectories)
        }
        externalDirectoryPermissions.push(...parsed.externalDirectoryPermissions ?? [])
        if (Array.isArray(doc?.permissions)) {
            const lastIndices = new Map<string, number>()
            doc.permissions.forEach((rule: unknown, index: number) => {
                if (collectExternalDirectoryPermissions([rule]).length === 0 || !isRecord(rule)) return
                lastIndices.set(rule.resource as string, index)
                record(["externalDirectoryPermissions"], "append", origin(config.path, "permissions", index), undefined, { resource: rule.resource as string, effect: rule.effect as PermissionAction })
            })
            for (const [pattern, effect] of Object.entries(parsed.externalDirectories ?? {})) {
                record(["externalDirectories", pattern], "replace", origin(config.path, "permissions", lastIndices.get(pattern) as number, "effect"), undefined, { resource: pattern, effect })
            }
        }
        if (parsed.sandbox) {
            sandbox = { ...sandbox, ...parsed.sandbox }
            for (const key of Object.keys(parsed.sandbox)) {
                const path = key === "sync_method" ? ["sync_method"] : ["distro", key === "distro_cache_path" ? "cache_path" : "expire"]
                record(["sandbox", key], "set", origin(config.path, "autocode", "sandbox", ...path))
            }
        }
        if (parsed.memory) {
            memory = { ...memory, ...parsed.memory }
            record(["memory", "directory"], "set", origin(config.path, "autocode", "memory", "directory"))
        }
        if (parsed.session) {
            session = { ...session, ...parsed.session }
            record(["session", "create_url"], "set", origin(config.path, "autocode", "session", "create_url"))
        }
        if (detailed && group.editable) captureSelectableProviders(group.editable.path)
    }

    return {
        ...(failure ? { failure } : {
            config: { tiers, externalDirectories, externalDirectoryPermissions, sandbox, memory, session, credentials },
            ...(detailed ? { tierResolution: { selectedProvider, selectedProviderOrigin, providerTiers } } : {}),
        }),
        candidates,
        trace,
        ...(detailed ? { selectableProviders } : {}),
    }
}

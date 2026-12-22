import type { HostClient, GuestRequest } from "@openchamber/sdk"
import type { SettingsEffectiveValue, SettingsOrigin, SettingsPatch, SettingsScope, SettingsSnapshot as ServiceSettings } from "../settings.js"
import type { CredentialProfileList, CredentialServiceProvider } from "../credentials.js"
import { isMappingName, MODEL_TIERS, PROFILE_FIELDS, PROVIDER_POLICIES } from "./transport.js"
import type {
    AutoChamberTransport, DirectoryEntry, DirectoryListing, ModelTier, ProfileDelete, ProfileKind, ProfileSummary, ProfileWrite,
    ProfilesSnapshot, ProviderPolicy, ProviderTiersView, ResolvedProvider, ScopeSettings, ScopeView, SettingWrite,
    SettingsSnapshot, TierField, TierViews, UiIssueCode, UiResult, ValueView,
} from "./transport.js"

type Scalar = string | number | boolean
type ScopeContext = { revision: string; rules: readonly DirectoryEntry[]; permissionCount: number; writable: boolean; roles: readonly ScopeView["role"][]; selectableProviders: readonly string[]; rawProviders: readonly string[] }
type ProfileContext = {
    providers: ReadonlySet<ResolvedProvider>; rows: readonly ProfileSummary[]
    createDestination?: ResolvedProvider; policy?: ProviderPolicy
}

const SCALAR_PATHS: Record<string, string[]> = {
    tierSelector: ["autocode", "tier"],
    syncMethod: ["autocode", "sandbox", "sync_method"],
    distroCachePath: ["autocode", "sandbox", "distro", "cache_path"],
    distroExpire: ["autocode", "sandbox", "distro", "expire"],
    memoryDirectory: ["autocode", "memory", "directory"],
    credentialsProvider: ["autocode", "credentials", "provider"],
}

function object(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function failure<T>(code: UiIssueCode): UiResult<T> {
    return { ok: false, issue: { code } }
}

function errorCode(code: unknown, status: number): UiIssueCode {
    switch (code) {
        case "conflict": case "stale_revision": case "profile_drift": case "duplicate_profile": return "conflict"
        case "profile_shadowed": return "shadowed"
        case "profile_not_found": return "missing"
        case "provider_not_allowed": return "provider-denied"
        case "provider_unavailable": return "provider-unavailable"
        case "io_error": return "unavailable"
        case "invalid_config": return "read-only"
        case "invalid_request": case "confirmation_required": case "plaintext_confirmation_required": return "invalid"
        case "write_failed": return "failed"
        case "partial_write": return "partial-write"
        case "unknown_write": return "unknown-write"
        case "rolled_back": return "rolled-back"
        default: return status === 404 ? "missing" : status === 413 ? "too-large" : "unavailable"
    }
}

async function request(host: Pick<HostClient, "serviceRequest">, input: GuestRequest): Promise<UiResult<unknown>> {
    try {
        const response = await host.serviceRequest(input)
        let data: unknown
        try { data = JSON.parse(response.body) as unknown } catch { data = undefined }
        if (response.status < 200 || response.status >= 300) {
            return failure(errorCode(object(data) && object(data.error) ? data.error.code : undefined, response.status))
        }
        if (response.status !== (input.method === "POST" && input.path === "/profiles" ? 201 : 200)) return failure("invalid")
        if (object(data) && data.ok === false) {
            return failure(errorCode(object(data.error) ? data.error.code : undefined, response.status))
        }
        return { ok: true, value: data }
    } catch {
        return failure("unavailable")
    }
}

function provider(value: CredentialServiceProvider): ResolvedProvider | undefined {
    if (value === "windows" || value === "linux" || value === "text") return value
    return undefined
}

function serviceProvider(value: ResolvedProvider): CredentialServiceProvider {
    return value
}

function origin(value: SettingsOrigin | null | undefined): string | undefined {
    if (!value) return undefined
    return `${value.file} [${value.path.join(".")}]${value.scopeId ? ` (${value.scopeId})` : ""}`
}

function samePath(left: readonly (string | number)[], right: readonly (string | number)[]): boolean {
    return left.length === right.length && left.every((part, index): boolean => part === right[index])
}

function validOrigin(value: unknown): boolean {
    return value === null || (object(value) && typeof value.file === "string" && Array.isArray(value.path)
        && value.path.every((part: unknown): boolean => typeof part === "string" || Number.isSafeInteger(part))
        && (value.scopeId === null || typeof value.scopeId === "string"))
}

function validEffective(value: unknown): boolean {
    if (value === null) return true
    if (!object(value) || !Array.isArray(value.values) || !Array.isArray(value.externalDirectory)) return false
    for (const item of value.values) {
        if (!object(item) || !Array.isArray(item.path) || !item.path.every((part: unknown): boolean => typeof part === "string")
            || !(item.value === null || typeof item.value === "string" || typeof item.value === "boolean"
                || (typeof item.value === "number" && Number.isFinite(item.value)))
            || !validOrigin(item.source) || !Array.isArray(item.overridden)
            || !item.overridden.every((origin: unknown): boolean => origin !== null && validOrigin(origin))
            || (item.cause !== undefined && (item.cause === null || !validOrigin(item.cause)))) return false
    }
    for (const rule of value.externalDirectory) {
        if (!object(rule) || typeof rule.resource !== "string" || !["allow", "deny", "ask"].includes(String(rule.effect))
            || !validOrigin(rule.source) || !Array.isArray(rule.overridden)
            || !rule.overridden.every((origin: unknown): boolean => origin !== null && validOrigin(origin))) return false
    }
    return true
}

function valueView<T extends Scalar>(scope: SettingsScope, effective: readonly SettingsEffectiveValue[] | undefined, path: string[]): ValueView<T> {
    const raw = scope.values.find((item): boolean => samePath(item.path, path))
    const resolved = effective?.find((item): boolean => samePath(item.path, path))
    const source = origin(resolved?.source)
    const state = scope.invalidPaths?.some((item): boolean => samePath(item, path)) ? "invalid"
        : effective === undefined ? "unavailable" : raw
            ? resolved?.source?.scopeId === scope.id && (samePath(resolved.source.path, path)
                || (samePath(path, SCALAR_PATHS.credentialsProvider) && samePath(resolved.source.path, ["credentials", "provider"]))) ? "local" : "overridden"
            : resolved?.value !== null && resolved?.value !== undefined ? resolved.source ? "inherited" : "unattributed" : "unset"
    return {
        ...(raw ? { raw: raw.value as T } : {}),
        ...(resolved?.value !== null && resolved?.value !== undefined ? { effective: resolved.value as T } : {}),
        ...(source === undefined ? {} : { source }),
        ...(resolved?.source ? { sourceOrigin: resolved.source } : {}),
        state,
        effectiveAvailable: effective !== undefined,
        ...(resolved ? { overridden: resolved.overridden.map(origin).filter((item): item is string => item !== undefined) } : {}),
        ...(resolved ? { overriddenOrigins: resolved.overridden } : {}),
        ...(resolved?.cause ? { cause: origin(resolved.cause) } : {}),
        ...(resolved?.cause ? { causeOrigin: resolved.cause } : {}),
    }
}

function tiers(scope: SettingsScope, effective: readonly SettingsEffectiveValue[] | undefined, prefix: string[]): TierViews {
    const result: Partial<Record<ModelTier, Partial<Record<TierField, ValueView<string>>>>> = {}
    for (const tier of MODEL_TIERS) {
        const fields: Partial<Record<TierField, ValueView<string>>> = {}
        for (const field of ["model", "variant"] as const) {
            fields[field] = valueView<string>(scope, effective, [...prefix, tier, field])
        }
        result[tier] = fields
    }
    return result
}

function scopeSettings(scope: SettingsScope, effective: ServiceSettings["effective"], defaults?: ServiceSettings["defaults"]): ScopeSettings {
    const values = effective?.values
    const names = new Set<string>()
    for (const name of [...(scope.rawProviders ?? []), ...(scope.selectableProviders ?? [])]) if (isMappingName(name)) names.add(name)
    for (const item of [...scope.values, ...(values ?? [])]) {
        const path = item.path
        if (path.length === 5 && path[0] === "autocode" && path[1] === "tiers"
            && !["__proto__", "prototype", "constructor", ...MODEL_TIERS].includes(path[2])) names.add(path[2])
    }
    const providerTiers: ProviderTiersView[] = [...names].map((name): ProviderTiersView => ({
        provider: name, tiers: tiers(scope, values, ["autocode", "tiers", name]),
    }))
    const raw: DirectoryEntry[] = scope.externalDirectory.map((rule): DirectoryEntry => ({
        id: String(rule.index), resource: rule.resource, effect: rule.effect, source: scope.file, state: "local",
    }))
    const resolved: DirectoryEntry[] | undefined = effective?.externalDirectory.map((rule, index): DirectoryEntry => ({
        id: String(index), resource: rule.resource, effect: rule.effect,
        ...(origin(rule.source) ? { source: origin(rule.source) } : {}), state: "inherited",
    }))
    return {
        tierSelector: valueView(scope, values, SCALAR_PATHS.tierSelector),
        directTiers: tiers(scope, values, ["autocode", "tiers"]),
        providerTiers,
        resolvedTiers: tiers({ ...scope, values: [] }, values, ["autocode", "tiers"]),
        syncMethod: { ...valueView(scope, values, SCALAR_PATHS.syncMethod), ...(defaults?.syncMethod !== undefined ? { defaultValue: defaults.syncMethod } : {}) },
        distroCachePath: { ...valueView(scope, values, SCALAR_PATHS.distroCachePath),
            ...(defaults?.distroCachePathHint !== undefined ? { conditionalCachePathDefault: defaults.distroCachePathHint } : {}) },
        distroExpire: { ...valueView(scope, values, SCALAR_PATHS.distroExpire),
            ...(defaults?.distroExpireByMethod ? { conditionalExpiryDefault: defaults.distroExpireByMethod } : {}) },
        memoryDirectory: { ...valueView(scope, values, SCALAR_PATHS.memoryDirectory), ...(defaults?.memoryDirectory !== undefined ? { defaultValue: defaults.memoryDirectory } : {}) },
        credentialsProvider: { ...valueView(scope, values, SCALAR_PATHS.credentialsProvider), ...(defaults?.credentialsProvider !== undefined ? { defaultValue: defaults.credentialsProvider } : {}) },
        externalDirectories: {
            raw, ...(resolved ? { effective: resolved } : {}),
            ...(effective ? { overridden: effective.externalDirectory.flatMap((rule): string[] =>
                rule.overridden.map(origin).filter((item): item is string => item !== undefined)) } : {}),
            state: raw.length ? "local" : resolved?.length ? "inherited" : "unset",
        },
    }
}

function settingsSnapshot(data: unknown): SettingsSnapshot | undefined {
    if (!object(data) || !Array.isArray(data.scopes) || !validEffective(data.effective)) return undefined
    if (data.defaults !== undefined && (!object(data.defaults)
        || (data.defaults.syncMethod !== undefined && (typeof data.defaults.syncMethod !== "string" || !["auto", "overlayfs", "reflink", "copy"].includes(data.defaults.syncMethod)))
        || (data.defaults.memoryDirectory !== undefined && typeof data.defaults.memoryDirectory !== "string")
        || (data.defaults.distroCachePathHint !== undefined && (typeof data.defaults.distroCachePathHint !== "string"
            || data.defaults.distroCachePathHint.length === 0 || data.defaults.distroCachePathHint.length > 8192
            || data.defaults.distroCachePathHint.includes("\0")))
        || (data.defaults.distroExpireByMethod !== undefined && (!object(data.defaults.distroExpireByMethod)
            || typeof data.defaults.distroExpireByMethod.copy !== "number" || !Number.isFinite(data.defaults.distroExpireByMethod.copy)
            || data.defaults.distroExpireByMethod.copy < 0 || !(data.defaults.distroExpireByMethod.otherwise === null
                || (typeof data.defaults.distroExpireByMethod.otherwise === "number" && Number.isFinite(data.defaults.distroExpireByMethod.otherwise)
                    && data.defaults.distroExpireByMethod.otherwise >= 0))))
        || (data.defaults.credentialsProvider !== undefined && (typeof data.defaults.credentialsProvider !== "string" || !["auto", "text", "windows", "linux"].includes(data.defaults.credentialsProvider))))) return undefined
    if (data.issue !== undefined && (!object(data.issue) || typeof data.issue.file !== "string"
        || (data.issue.code !== "invalid_config" && data.issue.code !== "unreadable"))) return undefined
    const ids = new Set<string>()
    for (const scope of data.scopes) {
        if (!object(scope) || typeof scope.id !== "string" || typeof scope.file !== "string"
            || typeof scope.scopeRoot !== "string" || !Array.isArray(scope.roles) || !Array.isArray(scope.values)
            || !Array.isArray(scope.externalDirectory) || !Number.isSafeInteger(scope.permissionCount) || (scope.permissionCount as number) < 0
            || !(scope.revision === null || typeof scope.revision === "string")
            || !["missing", "valid", "invalid", "unreadable"].includes(String(scope.state))) return undefined
        if (scope.selectableProviders !== undefined && (!Array.isArray(scope.selectableProviders)
            || scope.selectableProviders.some((name: unknown): boolean => typeof name !== "string"))) return undefined
        if (scope.rawProviders !== undefined && (!Array.isArray(scope.rawProviders)
            || scope.rawProviders.some((name: unknown): boolean => typeof name !== "string"))) return undefined
        if (scope.invalidPaths !== undefined && (!Array.isArray(scope.invalidPaths)
            || scope.invalidPaths.some((path: unknown): boolean => !Array.isArray(path)
                || path.some((part: unknown): boolean => typeof part !== "string")))) return undefined
        if (!scope.id || ids.has(scope.id) || scope.roles.length === 0
            || scope.roles.some((role: unknown): boolean => !["global", "worktree", "intermediate", "active"].includes(String(role)))) return undefined
        ids.add(scope.id)
        for (const item of scope.values) {
            if (!object(item) || !Array.isArray(item.path) || !item.path.every((part: unknown): boolean => typeof part === "string")
                || !(typeof item.value === "string" || typeof item.value === "boolean"
                    || (typeof item.value === "number" && Number.isFinite(item.value)))) return undefined
        }
        const indices = new Set<number>()
        for (const rule of scope.externalDirectory) {
            if (!object(rule) || !Number.isSafeInteger(rule.index) || (rule.index as number) < 0
                || (rule.index as number) >= (scope.permissionCount as number) || indices.has(rule.index as number)
                || typeof rule.resource !== "string" || !["allow", "deny", "ask"].includes(String(rule.effect))) return undefined
            indices.add(rule.index as number)
        }
    }
    const snapshot = data as unknown as ServiceSettings
    const scopes: ScopeView[] = snapshot.scopes.map((scope): ScopeView => {
        const roles = scope.roles.filter((role): role is ScopeView["role"] =>
            role === "global" || role === "worktree" || role === "intermediate" || role === "active")
        const revision = typeof scope.revision === "string" && scope.revision ? scope.revision : undefined
        return {
            id: scope.id, role: roles[0] ?? "global", roles, source: scope.file, scopeRoot: scope.scopeRoot,
            scopeState: scope.state, permissionCount: scope.permissionCount,
            writable: revision !== undefined && roles.length > 0 && scope.state !== "invalid" && scope.state !== "unreadable" && !snapshot.issue && snapshot.effective !== null,
            ...(revision ? { revision } : {}),
            ...(snapshot.issue ? { issue: { code: "read-only" as const } } : {}),
            settings: scopeSettings(scope, snapshot.effective, snapshot.defaults),
            selectableProviders: [...new Set([...(scope.selectableProviders ?? []), ...(scope.rawProviders ?? [])])].filter(isMappingName),
            rawProviders: (scope.rawProviders ?? []).filter(isMappingName),
        }
    })
    const contextNotice = object(data.notice) && data.notice.code === "no_active_directory"
        ? "No active directory. Showing global settings."
        : object(data.notice) && data.notice.code === "unverified_project"
            ? "Active directory has no verified project root. Showing global settings." : undefined
    const failureNotice = snapshot.issue ? `Configuration ${snapshot.issue.code}: ${snapshot.issue.file}. Loader resolution unavailable.` : undefined
    const notice = [contextNotice, failureNotice].filter((item): item is string => item !== undefined).join(" ") || undefined
    const active = scopes.find((scope): boolean => scope.roles?.includes("active") === true)
    const worktree = scopes.find((scope): boolean => scope.roles?.includes("worktree") === true)
    return {
        scopes, ...(active ? { activeScopeId: active.id, directory: active.scopeRoot } : {}),
        ...(worktree ? { worktree: worktree.scopeRoot } : {}), ...(notice ? { notice } : {}),
    }
}

function profileSnapshot(data: unknown): ProfilesSnapshot | undefined {
    if (!object(data) || data.ok !== true || !object(data.data)
        || !Array.isArray(data.data.profiles) || !Array.isArray(data.data.providers) || typeof data.data.truncated !== "boolean") return undefined
    const list = data.data as unknown as CredentialProfileList
    const providers: NonNullable<ProfilesSnapshot["providers"]>[number][] = []
    const seen = new Set<ResolvedProvider>()
    for (const item of list.providers) {
        if (!object(item) || typeof item.supported !== "boolean" || typeof item.readOnly !== "boolean"
            || typeof item.unavailable !== "boolean" || typeof item.truncated !== "boolean") return undefined
        const name = provider(item.provider)
        if (!name) continue
        if (seen.has(name)) return undefined
        seen.add(name)
        providers.push({ provider: name, supported: item.supported,
            writable: item.supported && !item.readOnly && !item.unavailable && !item.truncated,
            issues: [
                ...(item.readOnly ? [{ code: "read-only" as const }] : []),
                ...(item.truncated ? [{ code: "truncated" as const }] : item.unavailable ? [{ code: "provider-unavailable" as const }] : []),
            ] })
    }
    const profiles: ProfileSummary[] = []
    for (const row of list.profiles) {
        if (!object(row) || (row.kind !== "rest" && row.kind !== "ssh" && row.kind !== "db")
            || typeof row.id !== "string" || typeof row.readOnly !== "boolean" || typeof row.unavailable !== "boolean" || !object(row.configured)) return undefined
        const name = provider(row.provider)
        if (!name) continue
        if (PROFILE_FIELDS[row.kind].some((field): boolean => typeof row.configured[field] !== "boolean")) return undefined
        const summary = {
            id: row.id, provider: name,
            writable: providers.some((item): boolean => item.provider === name && item.writable)
                && !row.readOnly && !row.unavailable && typeof row.revision === "string" && row.revision.length > 0,
            issues: [
                ...(row.readOnly ? [{ code: "read-only" as const }] : []),
                ...(row.unavailable ? [{ code: "provider-unavailable" as const }] : []),
            ],
            ...(typeof row.revision === "string" && row.revision ? { revision: row.revision } : {}),
        }
        const configured = row.configured
        if (row.kind === "rest") {
            profiles.push({ ...summary, kind: "rest", fields: {
                authorization: configured.authorization === true, username: configured.username === true, password: configured.password === true,
            } })
        } else if (row.kind === "ssh") {
            if (row.values !== undefined && !object(row.values)) return undefined
            const values: Partial<Record<"host" | "username" | "port" | "keyfile" | "agent", string>> = {}
            for (const field of ["host", "username", "port", "keyfile", "agent"] as const) {
                const value = row.values?.[field]
                if (value !== undefined && typeof value !== "string") return undefined
                if (value !== undefined) values[field] = value
            }
            profiles.push({ ...summary, kind: "ssh", fields: {
                host: configured.host === true, username: configured.username === true, port: configured.port === true,
                keyfile: configured.keyfile === true, agent: configured.agent === true, password: configured.password === true,
                keypass: configured.keypass === true,
            }, values })
        } else {
            if (row.values !== undefined && !object(row.values)) return undefined
            const values: Partial<Record<"connection" | "username" | "password", string>> = {}
            for (const field of ["connection", "username", ...(name === "text" ? ["password" as const] : [])] as const) {
                const value = row.values?.[field]
                if (value !== undefined && typeof value !== "string") return undefined
                if (value !== undefined) values[field] = value
            }
            profiles.push({ ...summary, kind: "db", fields: {
                connection: configured.connection === true, username: configured.username === true, password: configured.password === true,
            }, values })
        }
    }
    const createDestination = list.createDestination === undefined ? undefined : provider(list.createDestination)
    if (list.createDestination !== undefined && (!createDestination
        || !providers.some((item): boolean => item.provider === createDestination && item.writable))) return undefined
    const policy = PROVIDER_POLICIES.find((value): boolean => value === list.policy)
    if (list.policy !== undefined && policy === undefined) return undefined
    return { profiles, providers, ...(createDestination ? { createDestination } : {}), ...(policy ? { policy } : {}),
        writable: providers.some((item): boolean => item.writable),
        issues: list.truncated ? [{ code: "truncated" }] : [], plaintextDisposition: "unknown" }
}

function settingPatches(change: SettingWrite["change"], context: ScopeContext): SettingsPatch[] | undefined {
    if (change.kind === "provider") {
        if (!isMappingName(change.name) || (change.op !== "create" && change.op !== "delete")
            || (change.op === "create" ? context.rawProviders.includes(change.name) : !context.rawProviders.includes(change.name))) return undefined
        return [change.op === "create"
            ? { op: "create-provider", name: change.name } : { op: "delete-provider", name: change.name }]
    }
    if (change.kind === "scalar") {
        const path = SCALAR_PATHS[change.key]
        if (!path || (change.key === "credentialsProvider" && !context.roles.includes("global"))) return undefined
        if (change.key === "credentialsProvider" && change.op === "set" && change.value === "auto") return undefined
        if (change.key === "tierSelector" && change.op === "set"
            && (!isMappingName(change.value) || !context.selectableProviders.includes(change.value))) return undefined
        return [change.op === "set" ? { op: "set", path, value: change.value } : { op: "remove", path }]
    }
    if (change.kind === "tier") {
        if (!["direct", "provider"].includes(change.map.kind) || !MODEL_TIERS.includes(change.tier) || !["model", "variant"].includes(change.field)) return undefined
        const name = change.map.kind === "provider" ? change.map.provider : undefined
        if (name !== undefined && (!name || ["__proto__", "prototype", "constructor", ...MODEL_TIERS].includes(name) || name.includes("\0"))) return undefined
        const path = ["autocode", "tiers", ...(name === undefined ? [] : [name]), change.tier, change.field]
        return [change.op === "set" ? { op: "set", path, value: change.value } : { op: "remove", path }]
    }
    if (change.op === "append") return [{ op: "insert-rule", resource: change.resource, effect: change.effect }]
    const position = context.rules.findIndex((rule): boolean => rule.id === change.id)
    if (position < 0) return undefined
    const index = Number(context.rules[position].id)
    if (!Number.isSafeInteger(index) || index < 0 || index >= context.permissionCount) return undefined
    if (change.op === "remove") return [{ op: "remove-rule", index }]
    if (change.op === "update") return [{ op: "update-rule", index, resource: change.resource, effect: change.effect }]
    const neighbor = context.rules[position + (change.direction === "up" ? -1 : 1)]
    if (!neighbor) return undefined
    const neighborIndex = Number(neighbor.id)
    if (!Number.isSafeInteger(neighborIndex) || neighborIndex < 0 || neighborIndex >= context.permissionCount) return undefined
    const rule = context.rules[position]
    return [{ op: "remove-rule", index }, { op: "insert-rule", index: neighborIndex, resource: rule.resource, effect: rule.effect }]
}

export function createSdkTransport(
    host: Pick<HostClient, "serviceRequest">, directory: string | null, active: () => boolean = (): boolean => true,
    profileScopeId?: string,
): AutoChamberTransport & { invalidateSettings(): void } {
    let scopes = new Map<string, ScopeContext>()
    let settingsGeneration = 0
    let settingsWritePending = false
    let profiles: ProfileContext | undefined
    function invalidateSettings(): void {
        settingsGeneration++
        scopes.clear()
    }
    function currentSettingsRead(generation: number): boolean {
        if (!active()) {
            invalidateSettings()
            return false
        }
        return generation === settingsGeneration && !settingsWritePending
    }
    return {
        invalidateSettings,
        async browseDirectories(path?: string): Promise<UiResult<DirectoryListing>> {
            if (!active() || (path !== undefined && (!path || path.length > 8192 || path.includes("\0")))) return failure("invalid")
            const result = await request(host, { method: "GET", path: "/directories", ...(path !== undefined ? { query: { directory: path } } : {}) })
            if (!active()) return failure("unavailable")
            if (!result.ok) return result
            const data = result.value
            if (!object(data) || (data.platform !== "windows" && data.platform !== "linux")
                || typeof data.path !== "string" || typeof data.parent !== "string"
                || !Array.isArray(data.directories) || data.directories.length > 2000) return failure("invalid")
            const absolute = data.platform === "windows" ? /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+(?:\\|$))/ : /^\//
            if (!absolute.test(data.path) || !absolute.test(data.parent) || data.path.length > 8192 || data.parent.length > 8192
                || data.path.includes("\0") || data.parent.includes("\0")
                || data.directories.some((name: unknown): boolean => typeof name !== "string" || !name || name === "." || name === ".."
                    || name.includes("\0") || name.includes("/") || (data.platform === "windows" && name.includes("\\")))) return failure("invalid")
            return { ok: true, value: data as unknown as DirectoryListing }
        },
        async readSettings(): Promise<UiResult<SettingsSnapshot>> {
            if (settingsWritePending) return failure("unavailable")
            invalidateSettings()
            const generation = settingsGeneration
            if (directory === "") return failure("invalid")
            const result = await request(host, { method: "GET", path: "/settings", ...(directory !== null ? { query: { directory } } : {}) })
            if (!currentSettingsRead(generation)) return failure("unavailable")
            if (!result.ok) return result
            try {
                const snapshot = settingsSnapshot(result.value)
                if (!snapshot) return failure("invalid")
                const nextScopes = new Map<string, ScopeContext>()
                for (const scope of snapshot.scopes) if (scope.revision) nextScopes.set(scope.id, {
                    revision: scope.revision, rules: scope.settings.externalDirectories?.raw ?? [], permissionCount: scope.permissionCount ?? 0,
                    writable: scope.writable, roles: scope.roles ?? [],
                    selectableProviders: scope.selectableProviders ?? [],
                    rawProviders: scope.rawProviders ?? [],
                })
                if (!currentSettingsRead(generation)) return failure("unavailable")
                scopes = nextScopes
                return { ok: true, value: snapshot }
            } catch { return failure("invalid") }
        },
        async writeSetting(input: SettingWrite): Promise<UiResult<void>> {
            if (!active()) {
                invalidateSettings()
                return failure("unavailable")
            }
            const scope = scopes.get(input.scopeId)
            if (!scope || !scope.writable || !input.revision || scope.revision !== input.revision) return failure("conflict")
            const patches = settingPatches(input.change, scope)
            if (!patches) return failure("invalid")
            invalidateSettings()
            settingsWritePending = true
            try {
                const result = await request(host, { method: "PATCH", path: "/settings", body: JSON.stringify({
                    ...(directory !== null ? { directory } : {}), scopeId: input.scopeId, revision: input.revision, patches,
                }) })
                if (!result.ok) return result
                try {
                    return settingsSnapshot(result.value) ? { ok: true, value: undefined } : failure("invalid")
                } catch { return failure("invalid") }
            } finally {
                settingsWritePending = false
                invalidateSettings()
            }
        },
        async readProfiles(): Promise<UiResult<ProfilesSnapshot>> {
            profiles = undefined
            if (!active() || directory === "" || (profileScopeId !== undefined && (!profileScopeId || profileScopeId.includes("\0")))) return failure("invalid")
            const result = await request(host, { method: "GET", path: "/profiles",
                ...(profileScopeId === undefined ? {} : { query: { scopeId: profileScopeId, ...(directory === null ? {} : { directory }) } }) })
            if (!active()) return failure("unavailable")
            if (!result.ok) return result
            try {
                const snapshot = profileSnapshot(result.value)
                if (!snapshot) return failure("invalid")
                profiles = { providers: new Set(snapshot.providers?.filter((item): boolean => item.writable).map((item): ResolvedProvider => item.provider)),
                    rows: snapshot.profiles, createDestination: snapshot.createDestination, policy: snapshot.policy }
                return { ok: true, value: snapshot }
            } catch { return failure("invalid") }
        },
        async writeProfile(input: ProfileWrite): Promise<UiResult<void>> {
            if (!active()) return failure("unavailable")
            if (profileScopeId === undefined || profileScopeId === "$applied") return failure("read-only")
            if (!profiles || !profiles.providers.has(input.provider)
                || (input.provider === "text" && input.plaintextConsent !== true)) return failure("writer-unavailable")
            if (input.mode === "create" && (!profiles.policy || input.expectedPolicy !== profiles.policy
                || input.provider !== profiles.createDestination)) return failure("conflict")
            if (input.mode === "update" && !profiles.rows.some((row): boolean => row.kind === input.kind && row.id === input.id
                && row.provider === input.provider && row.writable && !!input.revision && row.revision === input.revision)) return failure("conflict")
            const fields: Record<string, string | { op: "keep" | "clear" } | { op: "set"; value: string }> = {}
            const permitted: readonly string[] = PROFILE_FIELDS[input.kind as ProfileKind]
            for (const [field, operation] of Object.entries(input.fields)) {
                if (!permitted.includes(field) || !operation) return failure("invalid")
                if (operation.op === "set" && typeof operation.value === "string") fields[field] = input.mode === "create" ? operation.value : { op: "set", value: operation.value }
                else if (input.mode === "update" && (operation.op === "keep" || operation.op === "clear")) fields[field] = { op: operation.op }
                else return failure("invalid")
            }
            profiles = undefined
            const result = await request(host, { method: input.mode === "create" ? "POST" : "PATCH", path: "/profiles", body: JSON.stringify({
                kind: input.kind, id: input.id, provider: serviceProvider(input.provider), fields,
                scopeId: profileScopeId, ...(directory === null ? {} : { directory }),
                ...(input.mode === "update" ? { revision: input.revision } : {}),
                ...(input.mode === "create" ? { expectedPolicy: input.expectedPolicy } : {}),
                ...(input.provider === "text" ? { confirmPlaintext: true } : {}),
            }) })
            if (!result.ok) return result
            return object(result.value) && result.value.ok === true && object(result.value.data)
                ? { ok: true, value: undefined } : failure("invalid")
        },
        async deleteProfile(input: ProfileDelete): Promise<UiResult<void>> {
            if (!active()) return failure("unavailable")
            if (profileScopeId === undefined || profileScopeId === "$applied") return failure("read-only")
            if (!profiles || input.confirmed !== true || !profiles.providers.has(input.provider)
                || !profiles.rows.some((row): boolean => row.kind === input.kind && row.id === input.id
                    && row.provider === input.provider && row.writable && !!input.revision && row.revision === input.revision)) return failure("conflict")
            profiles = undefined
            const result = await request(host, { method: "DELETE", path: "/profiles", body: JSON.stringify({
                kind: input.kind, id: input.id, provider: serviceProvider(input.provider), revision: input.revision, confirm: true,
                scopeId: profileScopeId, ...(directory === null ? {} : { directory }),
            }) })
            if (!result.ok) return result
            return object(result.value) && result.value.ok === true && object(result.value.data) && result.value.data.deleted === true
                ? { ok: true, value: undefined } : failure("invalid")
        },
    }
}

import { normalizeCredentialId } from "./lookup"
import { CredentialError, isCredentialProviderPolicy, type CredentialKind, type CredentialProfileInput } from "./types"
import { serializeCredentialEnvelope } from "./validation"

export type CredentialConfigProfiles = {
    [K in CredentialKind]?: Record<string, CredentialProfileInput<K>>
}

export type CredentialConfigBranches = Partial<Record<"text" | "windows" | "linux", CredentialConfigProfiles>>

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CredentialError("invalid")
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new CredentialError("invalid")
    return value as Record<string, unknown>
}

export function validateCredentialConfigBranches(value: unknown): CredentialConfigBranches {
    try {
        const result: CredentialConfigBranches = Object.create(null)
        for (const [provider, branch] of Object.entries(record(value))) {
            if (provider !== "text" && provider !== "windows" && provider !== "linux") throw new CredentialError("invalid")
            const profiles: CredentialConfigProfiles = Object.create(null)
            for (const [kind, entries] of Object.entries(record(branch))) {
                if (kind !== "ssh" && kind !== "db" && kind !== "rest") throw new CredentialError("invalid")
                const byId: Record<string, CredentialProfileInput<typeof kind>> = Object.create(null)
                for (const [id, profile] of Object.entries(record(entries))) {
                    if (normalizeCredentialId(kind, id) !== id) throw new CredentialError("invalid")
                    const fields = record(profile)
                    if ((provider === "windows" && (Object.hasOwn(fields, "username") || Object.hasOwn(fields, "password")))
                        || (provider === "linux" && Object.keys(fields).length !== 0)) throw new CredentialError("invalid")
                    const serialized = serializeCredentialEnvelope(kind, fields)
                    byId[id] = (JSON.parse(serialized) as { fields: CredentialProfileInput<typeof kind> }).fields
                }
                Object.assign(profiles, { [kind]: byId })
            }
            result[provider] = profiles
        }
        return result
    } catch {
        throw new CredentialError("invalid")
    }
}

export function redactCredentialConfig(value: unknown): unknown {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value
    const root = value as Record<string, unknown>
    const ac = root.autocode
    const source = typeof ac === "object" && ac !== null && !Array.isArray(ac) ? ac as Record<string, unknown> : undefined
    const legacy = root.credentials
    const legacyBranches = typeof legacy === "object" && legacy !== null && !Array.isArray(legacy)
        && ["text", "windows", "linux"].some((key): boolean => Object.hasOwn(legacy, key))
    if (source === undefined && !legacyBranches) return value
    const redact = (credentials: unknown): unknown => {
        if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) return "[redacted]"
        const provider = (credentials as Record<string, unknown>).provider
        return isCredentialProviderPolicy(provider) ? { provider } : {}
    }
    return {
        ...root,
        ...(Object.hasOwn(root, "credentials") ? { credentials: redact(root.credentials) } : {}),
        ...(source === undefined ? {} : { autocode: {
            ...source,
            ...(Object.hasOwn(source, "credentials") ? { credentials: redact(source.credentials) } : {}),
        } }),
    }
}

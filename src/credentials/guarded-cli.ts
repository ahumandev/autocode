import {
    createCredentialProfileService,
    type CredentialProfileList,
    type CredentialProfileService,
    type CredentialProfileSummary,
    type CredentialServiceErrorCode,
} from "../autochamber/credentials"
import { readSettings, updateSettings, type SettingsContext, type SettingsSnapshot } from "../autochamber/settings"
import { DEFAULT_CREDENTIAL_PROVIDER } from "../config"
import { normalizeCredentialId } from "./lookup"
import type { CredentialKind } from "./types"

export interface GuardedCliDependencies {
    platform: NodeJS.Platform
    write(text: string): void
    review(text: string): void
    prompt(text: string): Promise<string>
    createService(expectedSid?: string): CredentialProfileService
    readSettings(): Promise<SettingsSnapshot>
    updateSettings(input: unknown): Promise<SettingsSnapshot>
}

const FIELDS: Readonly<Record<CredentialKind, readonly string[]>> = {
    db: ["connection", "username", "password"],
    rest: ["authorization", "username", "password"],
    ssh: ["host", "username", "port", "keyfile", "agent", "password", "keypass"],
}
const POLICY_PATH = ["autocode", "credentials", "provider"]

export const GUARDED_ERROR_MESSAGES: Readonly<Record<CredentialServiceErrorCode | "aborted" | "invalid", string>> = {
    invalid_request: "Invalid credential request.",
    confirmation_required: "Credential deletion confirmation is required.",
    plaintext_confirmation_required: "Plaintext credential confirmation is required.",
    provider_not_allowed: "Credential provider is not allowed by policy.",
    provider_unavailable: "Credential provider is unavailable.",
    duplicate_profile: "Credential profile already exists.",
    profile_not_found: "Credential profile was not found.",
    profile_shadowed: "Credential profile is shadowed.",
    stale_revision: "Credential profile or policy changed; retry the operation.",
    profile_drift: "Credential profile cannot be safely changed.",
    write_failed: "Credential write failed.",
    aborted: "Credential operation aborted.",
    invalid: "Invalid guarded credential command or input.",
    partial_write: "Credential mutation outcome is uncertain; verify the store before retrying.",
    unknown_write: "Credential mutation outcome is unknown. Refresh and verify both stores before retrying.",
    rolled_back: "Credential write failed and the native change was rolled back. Refresh before retrying.",
}

export class GuardedCliError extends Error {
    constructor(readonly code: keyof typeof GUARDED_ERROR_MESSAGES) {
        super("Credential operation failed.")
    }
}

export function createGuardedCliDependencies(
    platform: NodeJS.Platform,
    write: (text: string) => void,
    review: (text: string) => void,
    prompt: (text: string) => Promise<string>,
): GuardedCliDependencies {
    const context: SettingsContext = { worktree: process.cwd(), directory: process.cwd() }
    return {
        platform, write, review, prompt,
        createService: (expectedSid?: string): CredentialProfileService => createCredentialProfileService({ platform, expectedSid }),
        readSettings: (): Promise<SettingsSnapshot> => readSettings(context),
        updateSettings: (input: unknown): Promise<SettingsSnapshot> => updateSettings(context, input),
    }
}

function publicProfile(profile: CredentialProfileSummary): object {
    return { kind: profile.kind, id: profile.id, provider: profile.provider, readOnly: profile.readOnly,
        unavailable: profile.unavailable, configured: profile.configured }
}

function publicList(list: CredentialProfileList): object {
    return { ...list, profiles: list.profiles.map(publicProfile) }
}

function fieldsForReview(kind: CredentialKind, input: unknown, update: boolean): string[] {
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new GuardedCliError("invalid")
    const operations: string[] = []
    for (const [field, value] of Object.entries(input)) {
        if (!FIELDS[kind].includes(field)) throw new GuardedCliError("invalid")
        if (!update) {
            if (typeof value !== "string" || value.trim() === "") throw new GuardedCliError("invalid")
            operations.push(`${field}: set`)
            continue
        }
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new GuardedCliError("invalid")
        const edit = value as Record<string, unknown>
        if (edit.op === "keep" || edit.op === "clear") {
            if (Object.keys(edit).length !== 1) throw new GuardedCliError("invalid")
        } else if (edit.op === "set") {
            if (Object.keys(edit).length !== 2 || typeof edit.value !== "string" || edit.value.trim() === "") throw new GuardedCliError("invalid")
        } else throw new GuardedCliError("invalid")
        operations.push(`${field}: ${edit.op}`)
    }
    return operations
}

function profileArguments(args: readonly string[], platform: NodeJS.Platform): { kind: CredentialKind; id: string; expectedSid?: string } {
    const flags = new Map<string, string>()
    for (let index = 0; index < args.length; index += 2) {
        const flag = args[index]
        const value = args[index + 1]
        if ((flag !== "--kind" && flag !== "--key" && flag !== "--expected-sid")
            || flags.has(flag) || value === undefined || value.startsWith("--")) throw new GuardedCliError("invalid")
        flags.set(flag, value)
    }
    const kind = flags.get("--kind")
    const key = flags.get("--key")
    const expectedSid = flags.get("--expected-sid")
    if ((kind !== "db" && kind !== "rest" && kind !== "ssh") || key === undefined || key.length > 256
        || (platform === "win32" ? expectedSid === undefined || expectedSid.trim() === "" : expectedSid !== undefined)) throw new GuardedCliError("invalid")
    try {
        return { kind, id: normalizeCredentialId(kind, key), ...(expectedSid === undefined ? {} : { expectedSid }) }
    } catch {
        throw new GuardedCliError("invalid")
    }
}

async function confirm(deps: GuardedCliDependencies): Promise<void> {
    if (await deps.prompt("Type yes to confirm: ") !== "yes") throw new GuardedCliError("aborted")
}

async function profileCommand(command: string, args: readonly string[], deps: GuardedCliDependencies): Promise<void> {
    const { kind, id, expectedSid } = profileArguments(args, deps.platform)
    const service = deps.createService(expectedSid)
    const listed = await service.listCredentialProfiles()
    if (!listed.ok) throw new GuardedCliError(listed.error.code)
    const list = listed.data
    const profile = list.profiles.find((item): boolean => item.kind === kind && item.id === id)
    const provider = command === "create" ? list.createDestination : profile?.provider
    if (command === "create" && profile !== undefined) throw new GuardedCliError("duplicate_profile")
    if (command !== "create" && profile === undefined) throw new GuardedCliError("profile_not_found")
    if (provider === undefined || (command !== "create" && (profile?.readOnly || profile?.unavailable || profile?.revision === undefined))) {
        throw new GuardedCliError("provider_unavailable")
    }
    deps.review(`${JSON.stringify({ operation: command, kind, id, provider, policy: list.policy,
        ...(profile === undefined ? {} : { profile: publicProfile(profile) }) })}\n`)
    let fields: unknown
    if (command !== "delete") {
        const input = await deps.prompt("Enter fields as hidden JSON: ")
        try {
            fields = JSON.parse(input)
        } catch {
            throw new GuardedCliError("invalid")
        }
        const operations = fieldsForReview(kind, fields, command === "update")
        deps.review(`${JSON.stringify({ fields: operations })}\n`)
    }
    if (provider === "text" && command !== "delete") {
        deps.review("Warning: Confirmation consents to storing credentials unencrypted on disk.\n")
    }
    await confirm(deps)
    const result = command === "create"
        ? await service.createCredentialProfile({ kind, id, provider, expectedPolicy: list.policy, fields, confirmPlaintext: provider === "text" })
        : command === "update"
            ? await service.updateCredentialProfile({ kind, id, provider, revision: profile?.revision, fields, confirmPlaintext: provider === "text" })
            : await service.deleteCredentialProfile({ kind, id, provider, revision: profile?.revision, confirm: true })
    if (!result.ok) throw new GuardedCliError(result.error.code)
    deps.write(command === "delete" ? "Credential profile deleted.\n" : "Credential profile saved.\n")
}

async function policyCommand(args: readonly string[], deps: GuardedCliDependencies): Promise<void> {
    const setting = args.length === 2 && args[0] === "set" ? args[1] : undefined
    const reset = args.length === 1 && args[0] === "reset"
    if (args.length !== 0 && !reset && setting === undefined) throw new GuardedCliError("invalid")
    if (setting !== undefined && setting !== "text"
        && !(setting === "windows" && deps.platform === "win32")
        && !(setting === "linux" && deps.platform === "linux")) throw new GuardedCliError("invalid")
    const snapshot = await deps.readSettings()
    const globals = snapshot.scopes.filter((scope): boolean => scope.roles.includes("global"))
    if (globals.length !== 1 || snapshot.issue !== undefined || snapshot.effective === null) throw new GuardedCliError("provider_unavailable")
    const global = globals[0]
    if ((global.state !== "valid" && global.state !== "missing") || global.revision === null) throw new GuardedCliError("provider_unavailable")
    const raw = global.values.find((value): boolean => value.path.join(".") === POLICY_PATH.join("."))?.value
    const effective = snapshot.effective.values.find((value): boolean => value.path.join(".") === POLICY_PATH.join("."))?.value
        ?? snapshot.defaults?.credentialsProvider
    const current = `${JSON.stringify({ raw: raw ?? null, effective })}\n`
    if (args.length === 0) {
        deps.write(current)
        return
    }
    deps.review(current)
    deps.review(`${JSON.stringify({ operation: reset ? "reset" : "set", policy: reset ? snapshot.defaults?.credentialsProvider ?? DEFAULT_CREDENTIAL_PROVIDER : setting })}\n`)
    if (setting === "text") deps.review("Warning: Plaintext policy may store credentials unencrypted on disk.\n")
    await confirm(deps)
    await deps.updateSettings({ scopeId: global.id, revision: global.revision,
        patches: [reset ? { op: "remove", path: POLICY_PATH } : { op: "set", path: POLICY_PATH, value: setting }] })
    deps.write("Credential provider policy updated.\n")
}

export async function runGuardedCredentialsCli(args: readonly string[], deps: GuardedCliDependencies): Promise<void> {
    const [command, ...rest] = args
    if (command === "inspect" && rest.length === 0) {
        const result = await deps.createService().listCredentialProfiles()
        if (!result.ok) throw new GuardedCliError(result.error.code)
        deps.write(`${JSON.stringify(publicList(result.data))}\n`)
        return
    }
    if (command === "provider-policy") return policyCommand(rest, deps)
    if (command === "create" || command === "update" || command === "delete") return profileCommand(command, rest, deps)
    throw new GuardedCliError("invalid")
}

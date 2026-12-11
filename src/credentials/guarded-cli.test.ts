import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCredentialProfileService } from "../autochamber/credentials"
import type { SettingsSnapshot } from "../autochamber/settings"
import type { CredentialKind, CredentialProviderPolicy } from "./types"
import { runGuardedCredentialsCli, type GuardedCliDependencies } from "./guarded-cli"
import { LinuxProfilePartialError } from "./linux"

const SECRET = "hidden-credential-canary"
const CONNECTION = `postgres://user:${SECRET}@localhost/db`
const CHANGED_CONNECTION = "postgres://user@localhost/changed"

function fixture(): {
    deps: GuardedCliDependencies
    store: Map<string, Record<string, string>>
    output: string[]
    prompts: string[]
    answers: string[]
    updates: unknown[]
    setPolicy(policy: CredentialProviderPolicy): void
    failLinux(): void
    beforePrompt?: (prompt: string) => void
} {
    const store = new Map<string, Record<string, string>>()
    const output: string[] = []
    const prompts: string[] = []
    const answers: string[] = []
    const updates: unknown[] = []
    let policy: CredentialProviderPolicy = "text"
    let linuxFailure = false
    const service = createCredentialProfileService({
        platform: "linux",
        loadPolicy: async (): Promise<CredentialProviderPolicy> => policy,
        createProvider: async () => ({
            enumerate: async (kind: CredentialKind): Promise<string[]> => [...store.keys()]
                .filter((key): boolean => key.startsWith(`${kind}/`)).map((key): string => key.slice(kind.length + 1)),
            read: async (kind: CredentialKind, id: string) => {
                const profile = store.get(`${kind}/${id}`)
                return profile === undefined ? { status: "missing" as const } : { status: "found" as const, profile: { ...profile } }
            },
        }),
        writePlaintextAtomic: async (kind, id, fields, expected): Promise<void> => {
            const current = store.get(`${kind}/${id}`)
            if (expected.status === "missing" ? current !== undefined : JSON.stringify(current) !== JSON.stringify(expected.profile)) throw new Error()
            store.set(`${kind}/${id}`, { ...fields })
        },
        deletePlaintextAtomic: async (kind, id, expected): Promise<void> => {
            if (expected.status !== "found" || JSON.stringify(store.get(`${kind}/${id}`)) !== JSON.stringify(expected.profile)) throw new Error()
            store.delete(`${kind}/${id}`)
        },
        linuxWriter: {
            async write(kind, id, profile, guard): Promise<void> {
                if (linuxFailure) throw new LinuxProfilePartialError()
                const current = store.get(`${kind}/${id}`)
                if (guard.status === "missing" ? current !== undefined : JSON.stringify(current) !== JSON.stringify(guard.profile)) throw new Error()
                store.set(`${kind}/${id}`, { ...profile as Record<string, string> })
            },
            async delete(kind, id, guard): Promise<void> {
                if (linuxFailure) throw new LinuxProfilePartialError()
                if (guard.status !== "found" || JSON.stringify(store.get(`${kind}/${id}`)) !== JSON.stringify(guard.profile)) throw new Error()
                store.delete(`${kind}/${id}`)
            },
        },
    })
    const snapshot: SettingsSnapshot = {
        scopes: [{ id: "global", file: "/global/autocode.jsonc", scopeRoot: "/global", roles: ["global"],
            state: "valid", revision: "revision", values: [{ path: ["autocode", "credentials", "provider"], value: "text" }],
            externalDirectory: [], permissionCount: 0 }],
        defaults: { credentialsProvider: "auto" },
        effective: { values: [{ path: ["autocode", "credentials", "provider"], value: "text", source: null, overridden: [] }],
            externalDirectory: [] },
    }
    const result: ReturnType<typeof fixture> = {
        store, output, prompts, answers, updates,
        setPolicy(value): void { policy = value },
        failLinux(): void { linuxFailure = true },
        deps: {
            platform: "linux",
            write(text): void { output.push(text) },
            review(text): void { output.push(text) },
            async prompt(text): Promise<string> {
                prompts.push(text)
                result.beforePrompt?.(text)
                return answers.shift() ?? ""
            },
            createService: () => service,
            readSettings: async () => snapshot,
            updateSettings: async (input): Promise<SettingsSnapshot> => { updates.push(input); return snapshot },
        },
    }
    return result
}

const TARGET = ["--kind", "db", "--key", "selected"]

describe("guarded credentials CLI", (): void => {
    test.skipIf(process.platform === "win32")("text guarded commands write global config and preserve siblings", async (): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autocode-guarded-cli-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            await chmod(root, 0o700)
            const path = join(root, "autocode.jsonc")
            await writeFile(path, '{"autocode":{"credentials":{"provider":"text"}},"other":1}', { mode: 0o600 })
            const f = fixture()
            f.deps.platform = process.platform
            f.deps.createService = () => createCredentialProfileService()
            f.answers.push(JSON.stringify({ connection: CONNECTION, password: SECRET }), "yes")
            await runGuardedCredentialsCli(["create", ...TARGET], f.deps)
            const saved = JSON.parse(await readFile(path, "utf8"))
            expect(saved.autocode.credentials.text.db.SELECTED.password).toBe(SECRET)
            expect(saved.other).toBe(1)
            f.answers.push(JSON.stringify({ password: { op: "clear" } }), "yes")
            await runGuardedCredentialsCli(["update", ...TARGET], f.deps)
            expect(JSON.parse(await readFile(path, "utf8")).autocode.credentials.text.db.SELECTED).toEqual({ connection: CONNECTION })
            f.answers.push("yes")
            await runGuardedCredentialsCli(["delete", ...TARGET], f.deps)
            expect(JSON.parse(await readFile(path, "utf8")).autocode.credentials.text.db.SELECTED).toBeUndefined()
            expect(f.output.join("")).not.toContain(SECRET)
            expect(f.output.join("")).not.toContain(CONNECTION)
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            await rm(root, { recursive: true, force: true })
        }
    })

    test("Linux guarded create, update and delete use native writer without exposing fields", async (): Promise<void> => {
        const f = fixture()
        f.setPolicy("linux")
        f.answers.push(JSON.stringify({ connection: CONNECTION, password: SECRET }), "yes")
        await runGuardedCredentialsCli(["create", ...TARGET], f.deps)
        expect(f.store.get("db/SELECTED")?.password).toBe(SECRET)
        f.answers.push(JSON.stringify({ password: { op: "clear" } }), "yes")
        await runGuardedCredentialsCli(["update", ...TARGET], f.deps)
        expect(f.store.get("db/SELECTED")).toEqual({ connection: CONNECTION })
        f.answers.push("yes")
        await runGuardedCredentialsCli(["delete", ...TARGET], f.deps)
        expect(f.store.size).toBe(0)
        expect(f.output.join("")).not.toContain(SECRET)
        expect(f.output.join("")).not.toContain(CONNECTION)
    })

    test("Linux uncertain native write reports partial outcome without exposing secrets", async (): Promise<void> => {
        const f = fixture()
        f.setPolicy("linux")
        f.failLinux()
        f.answers.push(JSON.stringify({ connection: CONNECTION }), "yes")
        await expect(runGuardedCredentialsCli(["create", ...TARGET], f.deps)).rejects.toMatchObject({ code: "partial_write" })
        expect(f.store.size).toBe(0)
        expect(f.output.join("")).not.toContain(SECRET)
    })

    test("Linux guarded update rejects changes during review before writing", async (): Promise<void> => {
        const f = fixture()
        f.setPolicy("linux")
        f.store.set("db/SELECTED", { connection: CONNECTION, password: SECRET })
        f.answers.push(JSON.stringify({ password: { op: "clear" } }), "yes")
        f.beforePrompt = (prompt): void => {
            if (prompt.startsWith("Type")) f.store.set("db/SELECTED", { connection: CHANGED_CONNECTION })
        }
        await expect(runGuardedCredentialsCli(["update", ...TARGET], f.deps)).rejects.toMatchObject({ code: "stale_revision" })
        expect(f.store.get("db/SELECTED")).toEqual({ connection: CHANGED_CONNECTION })
        expect(f.output.join("")).not.toContain(SECRET)
    })

    test("inspect reports provider and field metadata without secrets or connection strings", async (): Promise<void> => {
        const f = fixture()
        f.store.set("db/SELECTED", { connection: CONNECTION, username: "visible-user", password: SECRET })
        await runGuardedCredentialsCli(["inspect"], f.deps)
        const result = JSON.parse(f.output.join(""))
        expect(result.policy).toBe("text")
        expect(result.createDestination).toBe("text")
        expect(result.profiles[0].configured.password).toBe(true)
        expect(result.profiles[0].values).toBeUndefined()
        expect(result.profiles[0].revision).toBeUndefined()
        expect(f.output.join("")).not.toContain(SECRET)
        expect(f.output.join("")).not.toContain("visible-user")
    })

    test("create requires review, explicit consent, and a unique profile", async (): Promise<void> => {
        const f = fixture()
        f.answers.push(JSON.stringify({ connection: CONNECTION, password: SECRET }), "yes")
        await runGuardedCredentialsCli(["create", ...TARGET], f.deps)
        expect(f.store.get("db/SELECTED")?.password).toBe(SECRET)
        expect(f.output.join("")).toContain("unencrypted")
        expect(f.output.join("")).toContain("connection: set")
        expect(f.output.join("")).not.toContain(SECRET)
        await expect(runGuardedCredentialsCli(["create", ...TARGET], f.deps)).rejects.toMatchObject({ code: "duplicate_profile" })
    })

    test("create rejects changed policy and cancelled confirmation", async (): Promise<void> => {
        const f = fixture()
        f.answers.push(JSON.stringify({ connection: CONNECTION }), "yes")
        f.beforePrompt = (prompt): void => { if (prompt.startsWith("Type")) f.setPolicy("auto") }
        await expect(runGuardedCredentialsCli(["create", ...TARGET], f.deps)).rejects.toMatchObject({ code: "stale_revision" })
        expect(f.store.size).toBe(0)
        f.setPolicy("text")
        f.beforePrompt = undefined
        f.answers.push(JSON.stringify({ connection: CONNECTION }), "no")
        await expect(runGuardedCredentialsCli(["create", ...TARGET], f.deps)).rejects.toMatchObject({ code: "aborted" })
        expect(f.store.size).toBe(0)
    })

    test("update preserves, replaces, and clears only requested fields", async (): Promise<void> => {
        const f = fixture()
        f.store.set("db/SELECTED", { connection: CONNECTION, username: "before", password: SECRET })
        f.answers.push(JSON.stringify({ connection: { op: "keep" }, username: { op: "set", value: "after" },
            password: { op: "clear" } }), "yes")
        await runGuardedCredentialsCli(["update", ...TARGET], f.deps)
        expect(f.store.get("db/SELECTED")).toEqual({ connection: CONNECTION, username: "after" })
        expect(f.output.join("")).toContain("password: clear")
        expect(f.output.join("")).not.toContain(SECRET)
    })

    test("update and delete reject profiles changed after review", async (): Promise<void> => {
        for (const command of ["update", "delete"]) {
            const f = fixture()
            f.store.set("db/SELECTED", { connection: CONNECTION, username: "before" })
            if (command === "update") f.answers.push(JSON.stringify({ username: { op: "clear" } }))
            f.answers.push("yes")
            f.beforePrompt = (prompt): void => {
                if (prompt.startsWith("Type")) f.store.set("db/SELECTED", { connection: CONNECTION, username: "changed" })
            }
            await expect(runGuardedCredentialsCli([command, ...TARGET], f.deps)).rejects.toMatchObject({ code: "stale_revision" })
            expect(f.store.get("db/SELECTED")?.username).toBe("changed")
        }
    })

    test("delete requires confirmation and removes only the reviewed profile", async (): Promise<void> => {
        const f = fixture()
        f.store.set("db/SELECTED", { connection: CONNECTION })
        f.store.set("db/OTHER", { connection: CONNECTION })
        f.answers.push("no")
        await expect(runGuardedCredentialsCli(["delete", ...TARGET], f.deps)).rejects.toMatchObject({ code: "aborted" })
        f.answers.push("yes")
        await runGuardedCredentialsCli(["delete", ...TARGET], f.deps)
        expect(f.store.has("db/SELECTED")).toBe(false)
        expect(f.store.has("db/OTHER")).toBe(true)
    })

    test("provider policy shows, sets, and resets only global policy with revision and confirmation", async (): Promise<void> => {
        const f = fixture()
        await runGuardedCredentialsCli(["provider-policy"], f.deps)
        expect(f.output.join("")).toContain('"effective":"text"')
        f.answers.push("yes", "yes")
        await runGuardedCredentialsCli(["provider-policy", "set", "linux"], f.deps)
        await runGuardedCredentialsCli(["provider-policy", "reset"], f.deps)
        expect(f.updates).toEqual([
            { scopeId: "global", revision: "revision", patches: [{ op: "set", path: ["autocode", "credentials", "provider"], value: "linux" }] },
            { scopeId: "global", revision: "revision", patches: [{ op: "remove", path: ["autocode", "credentials", "provider"] }] },
        ])
        await expect(runGuardedCredentialsCli(["provider-policy", "set", "windows"], f.deps)).rejects.toBeDefined()
        expect(f.updates).toHaveLength(2)
    })

    test("refuses unreviewed input and requires SID for Windows mutations", async (): Promise<void> => {
        const f = fixture()
        f.answers.push(JSON.stringify({ password: SECRET, unexpected: SECRET }))
        await expect(runGuardedCredentialsCli(["create", ...TARGET], f.deps)).rejects.toBeDefined()
        expect(f.store.size).toBe(0)
        expect(f.output.join("")).not.toContain(SECRET)
        f.deps.platform = "win32"
        await expect(runGuardedCredentialsCli(["delete", ...TARGET], f.deps)).rejects.toBeDefined()
    })

    test("passes asserted Windows SID to the guarded service", async (): Promise<void> => {
        const f = fixture()
        const createService = f.deps.createService
        let received: string | undefined
        f.deps.platform = "win32"
        f.deps.createService = (sid): ReturnType<typeof createService> => {
            received = sid
            return createService(sid)
        }
        f.store.set("db/SELECTED", { connection: CONNECTION })
        f.answers.push("yes")
        await runGuardedCredentialsCli(["delete", ...TARGET, "--expected-sid", "S-1-5-21-123"], f.deps)
        expect(received).toBe("S-1-5-21-123")
        expect(f.store.size).toBe(0)
    })

    test("policy writes fail closed when global settings are ambiguous or confirmation is refused", async (): Promise<void> => {
        const f = fixture()
        f.answers.push("no")
        await expect(runGuardedCredentialsCli(["provider-policy", "set", "text"], f.deps))
            .rejects.toMatchObject({ code: "aborted" })
        expect(f.output.join("")).toContain("unencrypted")
        expect(f.updates).toHaveLength(0)
        const read = f.deps.readSettings
        f.deps.readSettings = async (): Promise<SettingsSnapshot> => {
            const snapshot = await read()
            return { ...snapshot, scopes: [...snapshot.scopes, ...snapshot.scopes] }
        }
        await expect(runGuardedCredentialsCli(["provider-policy", "reset"], f.deps))
            .rejects.toMatchObject({ code: "provider_unavailable" })
        expect(f.updates).toHaveLength(0)
    })
})

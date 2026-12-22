import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntimeCredentialResolver } from "./runtime"
import { PLAINTEXT_CREDENTIAL_WARNING, type CredentialKind } from "./types"

const SECRET = "configured-text-secret-canary"
const profiles = {
    db: { connection: "database", password: SECRET },
    rest: { authorization: SECRET },
    ssh: { host: "host", username: "user", keypass: SECRET },
}

async function withRoot(action: (root: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "autocode-config-text-"))
    try {
        await chmod(root, 0o700)
        await action(root)
    } finally {
        await rm(root, { recursive: true, force: true })
    }
}

async function writeConfig(root: string, credentials: unknown, mode: number = 0o600): Promise<void> {
    const file = join(root, "autocode.jsonc")
    await writeFile(file, JSON.stringify({ autocode: { credentials } }), { mode })
    await chmod(file, mode)
}

describe.skipIf(process.platform !== "linux")("global text credential profiles", (): void => {
    for (const location of ["git", "workspace"] as const) {
        test(`resolves and enumerates configured text profiles in a ${location} root`, async (): Promise<void> => {
            await withRoot(async (temp): Promise<void> => {
                const root = join(temp, "config")
                const previousCwd = process.cwd()
                const previousConfig = process.env.OPENCODE_CONFIG_DIR
                try {
                    await mkdir(root, { mode: 0o700 })
                    if (location === "git") await mkdir(join(temp, ".git"))
                    else process.chdir(temp)
                    process.env.OPENCODE_CONFIG_DIR = root
                    await writeConfig(root, { text: {
                        db: { PROFILE: profiles.db }, rest: { PROFILE: profiles.rest }, ssh: { PROFILE: profiles.ssh },
                    } })
                    const warnings: string[] = []
                    const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: root, warn: (message): void => { warnings.push(message) } })
                    for (const kind of ["db", "rest", "ssh"] as CredentialKind[]) {
                        expect(await resolver.enumerate?.(kind)).toEqual({ ids: ["PROFILE"], unavailableProviders: [] })
                        expect(warnings).toEqual([])
                        expect(await resolver.resolve(kind, "profile")).toEqual({ kind, provider: "text", profile: profiles[kind] })
                        expect(warnings.splice(0)).toEqual([PLAINTEXT_CREDENTIAL_WARNING])
                    }
                } finally {
                    process.chdir(previousCwd)
                    if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
                    else process.env.OPENCODE_CONFIG_DIR = previousConfig
                }
            })
        })
    }

    test("resolves all kinds from global JSONC and enumerates them", async (): Promise<void> => {
        await withRoot(async (root): Promise<void> => {
            const credentials = { provider: "text", text: {
                db: { PROFILE: profiles.db }, rest: { PROFILE: profiles.rest }, ssh: { PROFILE: profiles.ssh },
            } }
            await writeFile(join(root, "autocode.jsonc"), `// global profiles\n${JSON.stringify({ autocode: { credentials } })}`, { mode: 0o600 })
            const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: root, warn: (): void => {} })
            for (const kind of ["db", "rest", "ssh"] as CredentialKind[]) {
                expect(await resolver.resolve(kind, "profile")).toEqual({ kind, provider: "text", profile: profiles[kind] })
                expect((await resolver.enumerate?.(kind))?.ids).toEqual(["PROFILE"])
            }
        })
    })

    test("configured profiles replace legacy profiles without field merging", async (): Promise<void> => {
        await withRoot(async (root): Promise<void> => {
            await mkdir(join(root, "credentials"), { mode: 0o700 })
            await writeFile(join(root, "credentials", "profiles.json"), JSON.stringify({
                version: 1, profiles: { db: { PROFILE: { connection: "legacy", password: "legacy-password" }, OLD: { connection: "old" } } },
            }), { mode: 0o600 })
            await writeConfig(root, { text: { db: { PROFILE: { connection: "configured" } } } })
            const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: root, warn: (): void => {} })
            expect((await resolver.resolve("db", "profile")).profile).toEqual({ connection: "configured" })
            expect((await resolver.resolve("db", "old")).profile).toEqual({ connection: "old" })
            expect((await resolver.enumerate?.("db"))?.ids).toEqual(["OLD", "PROFILE"])
            await writeConfig(root, { text: { db: { PROFILE: { password: SECRET } } },
                windows: { db: { PROFILE: { connection: "native-only" } } } })
            await expect(resolver.resolve("db", "profile")).rejects.toMatchObject({ code: "incomplete" })
        })
    })

    test("resolves worktree and nested text profiles in configuration order", async (): Promise<void> => {
        await withRoot(async (root): Promise<void> => {
            const global = join(root, "global")
            const worktree = join(root, "project")
            const directory = join(worktree, "nested")
            await mkdir(global, { mode: 0o700 })
            await mkdir(join(worktree, ".opencode"), { recursive: true, mode: 0o700 })
            await mkdir(join(directory, ".opencode"), { recursive: true, mode: 0o700 })
            await writeConfig(global, { text: { rest: { API: { authorization: "global" }, INHERITED: { authorization: SECRET } } } })
            await writeConfig(join(worktree, ".opencode"), { text: { rest: { API: { authorization: "worktree" } } } })
            await writeConfig(join(directory, ".opencode"), { text: { rest: { API: { authorization: "nested" } } } })
            const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: global, worktree, directory, warn: (): void => {} })
            expect((await resolver.resolve("rest", "api")).profile).toEqual({ authorization: "nested" })
            expect((await resolver.resolve("rest", "inherited")).profile).toEqual({ authorization: SECRET })
            expect((await resolver.enumerate?.("rest"))?.ids).toEqual(["API", "INHERITED"])
            await chmod(join(directory, ".opencode", "autocode.jsonc"), 0o644)
            await expect(resolver.resolve("rest", "api")).rejects.toMatchObject({ code: "denied" })
            await rm(join(directory, ".opencode", "autocode.jsonc"))
            expect((await resolver.resolve("rest", "api")).profile).toEqual({ authorization: "worktree" })
            await rm(join(worktree, ".opencode", "autocode.jsonc"))
            expect((await resolver.resolve("rest", "api")).profile).toEqual({ authorization: "global" })
        })
    })

    test("allows legacy profiles when global policy-only config is not private", async (): Promise<void> => {
        await withRoot(async (root): Promise<void> => {
            await mkdir(join(root, "credentials"), { mode: 0o700 })
            await writeFile(join(root, "credentials", "profiles.json"), JSON.stringify({
                version: 1, profiles: { db: { PROFILE: profiles.db } },
            }), { mode: 0o600 })
            await writeConfig(root, { provider: "text" }, 0o644)
            const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: root, warn: (): void => {} })
            expect((await resolver.resolve("db", "profile")).profile).toEqual(profiles.db)
        })
    })

    test("rejects unsafe and malformed configuration without exposing secrets", async (): Promise<void> => {
        await withRoot(async (root): Promise<void> => {
            const resolver = createRuntimeCredentialResolver({ provider: "text", globalConfigRoot: root, warn: (): void => {} })
            await writeConfig(root, { text: { db: { PROFILE: profiles.db } } }, 0o644)
            const denied = await resolver.resolve("db", "profile").catch((error: unknown): unknown => error)
            expect(denied).toMatchObject({ code: "denied" })
            expect(String(denied)).not.toContain(SECRET)
            await writeConfig(root, { text: { db: { PROFILE: { wrong: SECRET } } } })
            const invalid = await resolver.resolve("db", "profile").catch((error: unknown): unknown => error)
            expect(invalid).toMatchObject({ code: "invalid" })
            expect(`${String(invalid)} ${JSON.stringify(invalid)}`).not.toContain(SECRET)
        })
    })
})

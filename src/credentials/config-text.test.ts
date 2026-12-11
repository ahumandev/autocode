import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntimeCredentialResolver } from "./runtime"
import type { CredentialKind } from "./types"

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

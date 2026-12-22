import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSettings, updateSettings } from "./autochamber/settings"

describe.skipIf(process.platform !== "linux")("settings and global credential configuration", (): void => {
    test.serial("edits non-private policy-only config without exposing private profile values", async (): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autocode-settings-security-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        try {
            process.env.OPENCODE_CONFIG_DIR = root
            const file = join(root, "autocode.jsonc")
            await writeFile(file, JSON.stringify({ autocode: { credentials: { provider: "text" } } }), { mode: 0o644 })
            await chmod(file, 0o644)
            const snapshot = await readSettings({})
            const global = snapshot.scopes.find((scope): boolean => scope.roles.includes("global"))
            if (!global?.revision) throw new Error("Missing settings revision")
            await updateSettings({}, { scopeId: global.id, revision: global.revision,
                patches: [{ op: "set", path: ["autocode", "memory", "directory"], value: "custom" }] })
            expect(await readFile(file, "utf8")).toContain("custom")

            const secret = "settings-profile-canary"
            await writeFile(file, JSON.stringify({ autocode: {
                memory: { directory: "before" },
                credentials: { provider: "text", text: { db: { PROFILE: { connection: secret } } } },
            } }))
            await chmod(file, 0o600)
            const privateSnapshot = await readSettings({})
            expect(JSON.stringify(privateSnapshot)).not.toContain(secret)
            const privateGlobal = privateSnapshot.scopes.find((scope): boolean => scope.roles.includes("global"))
            expect(privateGlobal?.state).toBe("valid")
            expect(privateGlobal?.values).toContainEqual({ path: ["autocode", "memory", "directory"], value: "before" })
            if (!privateGlobal?.revision) throw new Error("Missing private settings revision")

            await chmod(file, 0o644)
            const unsafeSnapshot = await readSettings({})
            const unsafeGlobal = unsafeSnapshot.scopes.find((scope): boolean => scope.roles.includes("global"))
            expect(unsafeGlobal?.state).toBe("unreadable")
            expect(unsafeGlobal?.revision).toBeNull()
            expect(JSON.stringify(unsafeSnapshot)).not.toContain(secret)
            const update = { scopeId: privateGlobal.id, revision: privateGlobal.revision,
                patches: [{ op: "set" as const, path: ["autocode", "memory", "directory"], value: "after" }] }
            await expect(updateSettings({}, update)).rejects.toMatchObject({ code: "io_error" })
            expect(await readFile(file, "utf8")).toContain(secret)

            await chmod(file, 0o600)
            const result = await updateSettings({}, update)
            expect(JSON.stringify(result)).not.toContain(secret)
            expect(result.scopes.find((scope): boolean => scope.roles.includes("global"))?.state).toBe("valid")
            expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ autocode: {
                memory: { directory: "after" },
                credentials: { provider: "text", text: { db: { PROFILE: { connection: secret } } } },
            } })
            expect((await stat(file)).mode & 0o777).toBe(0o600)
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            await rm(root, { recursive: true, force: true })
        }
    })
})

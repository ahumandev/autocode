import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
            await writeFile(file, JSON.stringify({ autocode: { credentials: {
                text: { db: { PROFILE: { connection: secret } } },
            } } }))
            await chmod(file, 0o600)
            const privateSnapshot = await readSettings({})
            expect(JSON.stringify(privateSnapshot)).not.toContain(secret)
            expect(privateSnapshot.scopes.find((scope): boolean => scope.roles.includes("global"))?.state).toBe("unreadable")
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            await rm(root, { recursive: true, force: true })
        }
    })
})

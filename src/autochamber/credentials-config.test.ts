import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCredentialProfileService } from "./credentials"

describe("AutoChamber config credential writes", () => {
    test.serial("creates, updates, and deletes global text profiles without exposing their values", async (): Promise<void> => {
        if (process.platform === "win32") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-profile-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = root
        const file = join(root, "autocode.jsonc")
        const secret = "config-profile-canary"
        try {
            chmodSync(root, 0o700)
            writeFileSync(file, '{\n  // preserve global comment\n  "autocode": { "credentials": { "provider": "text" } }\n}\n', { mode: 0o600 })
            chmodSync(file, 0o600)
            const service = createCredentialProfileService()
            const listing = await service.listCredentialProfiles()
            expect(listing.ok).toBe(true)
            if (!listing.ok) throw new Error("Listing unavailable")
            expect(listing.data.createDestination).toBe("text")
            const created = await service.createCredentialProfile({
                kind: "rest", id: "api", provider: "text", expectedPolicy: "text",
                fields: { authorization: secret }, confirmPlaintext: true,
            })
            expect(created.ok).toBe(true)
            if (!created.ok) throw new Error("Create failed")
            expect(JSON.stringify(created)).not.toContain(secret)
            expect(readFileSync(file, "utf8")).toContain(secret)
            expect(readFileSync(file, "utf8")).toContain("// preserve global comment")
            writeFileSync(file, `${readFileSync(file, "utf8")}\n// concurrent edit\n`)
            const staleConfig = await service.updateCredentialProfile({
                kind: "rest", id: "api", provider: "text", revision: created.data.revision,
                fields: { authorization: { op: "set", value: "stale" } }, confirmPlaintext: true,
            })
            expect(staleConfig).toMatchObject({ ok: false, error: { code: "stale_revision" } })
            const refreshed = await service.listCredentialProfiles()
            if (!refreshed.ok) throw new Error("Refresh failed")
            const revision = refreshed.data.profiles.find((row): boolean => row.id === "API")?.revision
            if (!revision) throw new Error("Missing refreshed revision")
            const updated = await service.updateCredentialProfile({
                kind: "rest", id: "api", provider: "text", revision,
                fields: { authorization: { op: "set", value: `${secret}-updated` } }, confirmPlaintext: true,
            })
            expect(updated.ok).toBe(true)
            if (!updated.ok) throw new Error("Update failed")
            expect(JSON.stringify(updated)).not.toContain(secret)
            const stale = await service.updateCredentialProfile({
                kind: "rest", id: "api", provider: "text", revision: created.data.revision,
                fields: { authorization: { op: "set", value: "stale" } }, confirmPlaintext: true,
            })
            expect(stale).toMatchObject({ ok: false, error: { code: "stale_revision" } })
            const removed = await service.deleteCredentialProfile({
                kind: "rest", id: "api", provider: "text", revision: updated.data.revision, confirm: true,
            })
            expect(removed).toEqual({ ok: true, data: { deleted: true } })
            expect(readFileSync(file, "utf8")).not.toContain(secret)
            expect(readFileSync(file, "utf8")).toContain("// preserve global comment")
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            rmSync(root, { recursive: true, force: true })
        }
    })
})

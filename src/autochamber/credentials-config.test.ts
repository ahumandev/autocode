import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCredentialProfileService } from "./credentials"
import { settingsScopeId } from "./settings"
import { createAutoChamberServiceHandlers } from "./service/handlers"
import { AutoChamberServiceResponse } from "./service/server"

describe("AutoChamber config credential writes", () => {
    test.serial("resolves policy at global, worktree and Applied scope boundaries", async (): Promise<void> => {
        if (process.platform !== "linux") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-scoped-policy-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        const worktree = join(root, "worktree")
        const directory = join(worktree, "nested")
        const local = join(worktree, ".opencode")
        const nested = join(directory, ".opencode")
        const globalFile = join(root, "autocode.jsonc")
        const localFile = join(local, "autocode.jsonc")
        const secret = "scoped-policy-secret"
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            chmodSync(root, 0o700)
            mkdirSync(local, { recursive: true, mode: 0o700 })
            mkdirSync(nested, { recursive: true, mode: 0o700 })
            writeFileSync(globalFile, '{"autocode":{"credentials":{"provider":"windows"}}}', { mode: 0o600 })
            writeFileSync(localFile, '{"autocode":{"credentials":{"provider":"text"}}}', { mode: 0o600 })
            writeFileSync(join(nested, "autocode.jsonc"), '{"autocode":{"credentials":{"provider":"windows"}}}', { mode: 0o600 })
            const handlers = createAutoChamberServiceHandlers({ projects: [{ directory, worktree }] })
            const global = await handlers.listProfiles!(directory, settingsScopeId(globalFile))
            const localList = await handlers.listProfiles!(directory, settingsScopeId(localFile))
            const applied = await handlers.listProfiles!(directory, "$applied")
            expect(global).toMatchObject({ ok: true, data: { policy: "windows" } })
            expect(localList).toMatchObject({ ok: true, data: { policy: "text", createDestination: "text" } })
            expect(applied).toMatchObject({ ok: true, data: { policy: "windows" } })
            const base = { directory, scopeId: settingsScopeId(localFile), kind: "rest", id: "api", provider: "text" }
            const created = await handlers.createProfile!({
                ...base, expectedPolicy: "text", confirmPlaintext: true, fields: { authorization: secret },
            })
            if (created instanceof AutoChamberServiceResponse || created.ok !== true) throw new Error("Create failed")
            expect(JSON.stringify(created)).not.toContain(secret)
            const originalLocal = readFileSync(localFile, "utf8")
            writeFileSync(localFile, originalLocal.replace(/"provider"\s*:\s*"text"/, '"provider":"windows"'))
            expect(await handlers.patchProfile!({
                ...base, revision: (created.data as { revision: string }).revision,
                confirmPlaintext: true, fields: { authorization: { op: "set", value: "replacement" } },
            })).toMatchObject({ status: 400, body: { error: { code: "provider_not_allowed" } } })
            writeFileSync(localFile, originalLocal)
            const updated = await handlers.patchProfile!({
                ...base, revision: (created.data as { revision: string }).revision,
                confirmPlaintext: true, fields: { authorization: { op: "set", value: `${secret}-updated` } },
            })
            if (updated instanceof AutoChamberServiceResponse || updated.ok !== true) throw new Error("Update failed")
            const removed = await handlers.deleteProfile!({
                ...base, revision: (updated.data as { revision: string }).revision, confirm: true,
            })
            expect(removed).toEqual({ ok: true, data: { deleted: true } })
            expect(readFileSync(globalFile, "utf8")).not.toContain(secret)
            expect(readFileSync(join(nested, "autocode.jsonc"), "utf8")).not.toContain(secret)
            expect(await handlers.createProfile!({ ...base, provider: "windows", fields: { authorization: secret } }))
                .toMatchObject({ status: 400, body: { error: { code: "provider_not_allowed" } } })
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            rmSync(root, { recursive: true, force: true })
        }
    })

    test.serial("Applied policy uses the active directory override and rejects invalid local policy", async (): Promise<void> => {
        if (process.platform !== "linux") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-applied-policy-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        const worktree = join(root, "project")
        const directory = join(worktree, "nested")
        const local = join(worktree, ".opencode")
        const nested = join(directory, ".opencode")
        const secret = "applied-policy-secret"
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            chmodSync(root, 0o700)
            mkdirSync(local, { recursive: true, mode: 0o700 })
            mkdirSync(nested, { recursive: true, mode: 0o700 })
            writeFileSync(join(root, "autocode.jsonc"), '{"autocode":{"credentials":{"provider":"windows"}}}', { mode: 0o600 })
            writeFileSync(join(local, "autocode.jsonc"), '{"autocode":{"credentials":{"provider":"windows"}}}', { mode: 0o600 })
            const file = join(nested, "autocode.jsonc")
            writeFileSync(file, JSON.stringify({ autocode: { credentials: {
                provider: "text", text: { rest: { API: { authorization: secret } } },
            } } }), { mode: 0o600 })
            const handlers = createAutoChamberServiceHandlers({ projects: [{ directory, worktree }] })
            const applied = await handlers.listProfiles!(directory, "$applied")
            expect(applied).toMatchObject({ ok: true, data: { policy: "text", profiles: [{ id: "API", readOnly: true }] } })
            expect(JSON.stringify(applied)).not.toContain(secret)
            writeFileSync(file, '{"autocode":{"credentials":{"provider":"invalid"}}}', { mode: 0o600 })
            expect(await handlers.listProfiles!(directory, "$applied"))
                .toMatchObject({ status: 400, body: { error: { code: "provider_unavailable" } } })
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            rmSync(root, { recursive: true, force: true })
        }
    })

    test.serial("Applied listing resolves local precedence without exposing secrets", async (): Promise<void> => {
        if (process.platform === "win32") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-applied-profile-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        const worktree = join(root, "worktree")
        const directory = join(worktree, "nested")
        const local = join(worktree, ".opencode")
        const nested = join(directory, ".opencode")
        const secret = "applied-secret-canary"
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            chmodSync(root, 0o700)
            mkdirSync(local, { recursive: true, mode: 0o700 })
            mkdirSync(nested, { recursive: true, mode: 0o700 })
            const contents = (host: string): string => JSON.stringify({ autocode: { credentials: { text: {
                ssh: { SERVER: { host, password: secret } },
            } } } })
            writeFileSync(join(root, "autocode.jsonc"), JSON.stringify({ autocode: { credentials: {
                provider: "text", text: { ssh: { SERVER: { host: "global", password: secret },
                    INHERITED: { host: "inherited", password: secret } } },
            } } }), { mode: 0o600 })
            writeFileSync(join(local, "autocode.jsonc"), contents("worktree"), { mode: 0o600 })
            writeFileSync(join(nested, "autocode.jsonc"), contents("nested"), { mode: 0o600 })
            const handlers = createAutoChamberServiceHandlers({ projects: [{ directory, worktree }] })
            const listing = await handlers.listProfiles!(directory, "$applied")
            if (listing instanceof AutoChamberServiceResponse || listing.ok !== true) throw new Error("Listing failed")
            const data = listing.data as { profiles: { id: string; values?: { host?: string }; readOnly: boolean }[]; createDestination?: string }
            expect(data.profiles.find((row): boolean => row.id === "SERVER")).toMatchObject({ readOnly: true, values: { host: "nested" } })
            expect(data.profiles.find((row): boolean => row.id === "INHERITED")).toMatchObject({ readOnly: true, values: { host: "inherited" } })
            expect(data.createDestination).toBeUndefined()
            expect(JSON.stringify(listing)).not.toContain(secret)
            rmSync(join(nested, "autocode.jsonc"))
            const inherited = await handlers.listProfiles!(directory, "$applied")
            if (inherited instanceof AutoChamberServiceResponse || inherited.ok !== true) throw new Error("Listing failed")
            const rows = (inherited.data as typeof data).profiles
            expect(rows.find((row): boolean => row.id === "SERVER")?.values?.host).toBe("worktree")
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            rmSync(root, { recursive: true, force: true })
        }
    })

    test.serial("validates scope and mutates only worktree text profiles", async (): Promise<void> => {
        if (process.platform === "win32") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-scoped-profile-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        const worktree = join(root, "worktree")
        const local = join(worktree, ".opencode")
        const global = join(root, "autocode.jsonc")
        const localFile = join(local, "autocode.jsonc")
        const secret = "scoped-profile-secret"
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            chmodSync(root, 0o700)
            mkdirSync(local, { recursive: true, mode: 0o700 })
            const original = '{"autocode":{"credentials":{"provider":"text","text":{"rest":{"API":{"authorization":"inherited"}}}}}}'
            writeFileSync(global, original, { mode: 0o600 })
            const handlers = createAutoChamberServiceHandlers({ projects: [{ directory: worktree, worktree }] })
            const scopeId = settingsScopeId(localFile)
            const base = { directory: worktree, scopeId, kind: "rest", id: "api", provider: "text" }
            const input = { ...base, fields: { authorization: secret }, confirmPlaintext: true, expectedPolicy: "text" }
            const { scopeId: _scopeId, ...unscoped } = input
            expect(await handlers.createProfile!(unscoped)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } })
            const invalid = await handlers.createProfile!({ ...input, scopeId: "invalid" })
            expect(invalid).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } })
            const applied = await handlers.createProfile!({ ...input, scopeId: "$applied" })
            expect(applied).toMatchObject({ status: 400, body: { error: { code: "provider_unavailable" } } })
            const created = await handlers.createProfile!(input)
            expect(created).not.toBeInstanceOf(AutoChamberServiceResponse)
            if (created instanceof AutoChamberServiceResponse || created.ok !== true) throw new Error("Create failed")
            const createdRevision = (created.data as { revision: string }).revision
            expect(JSON.stringify(created)).not.toContain(secret)
            expect(readFileSync(global, "utf8")).toBe(original)
            expect(readFileSync(localFile, "utf8")).toContain(secret)
            const appliedDelete = await handlers.deleteProfile!({ ...base, scopeId: "$applied", revision: createdRevision, confirm: true })
            expect(appliedDelete).toMatchObject({ status: 400, body: { error: { code: "provider_unavailable" } } })
            expect(readFileSync(localFile, "utf8")).toContain(secret)
            const updated = await handlers.patchProfile!({
                ...base, revision: createdRevision, confirmPlaintext: true,
                fields: { authorization: { op: "set", value: `${secret}-updated` } },
            })
            if (updated instanceof AutoChamberServiceResponse || updated.ok !== true) throw new Error("Update failed")
            const updatedRevision = (updated.data as { revision: string }).revision
            expect(JSON.stringify(updated)).not.toContain(secret)
            const stale = await handlers.deleteProfile!({ ...base, revision: createdRevision, confirm: true })
            expect(stale).toMatchObject({ status: 409, body: { error: { code: "stale_revision" } } })
            const listing = await handlers.listProfiles!(worktree, scopeId)
            expect(JSON.stringify(listing)).not.toContain(secret)
            const removed = await handlers.deleteProfile!({ ...base, revision: updatedRevision, confirm: true })
            expect(removed).toEqual({ ok: true, data: { deleted: true } })
            expect(readFileSync(global, "utf8")).toBe(original)
            expect(readFileSync(localFile, "utf8")).not.toContain(secret)
            const globalCreated = await handlers.createProfile!({
                ...input, scopeId: settingsScopeId(global), id: "global_only",
            })
            expect(globalCreated).not.toBeInstanceOf(AutoChamberServiceResponse)
            expect(readFileSync(global, "utf8")).toContain(secret)
            expect(readFileSync(localFile, "utf8")).not.toContain(secret)
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            rmSync(root, { recursive: true, force: true })
        }
    })

    test("rejects native profile mutations in worktree scope", async (): Promise<void> => {
        const service = createCredentialProfileService({
            platform: "linux",
            scope: { kind: "worktree", worktree: "/synthetic" },
            loadPolicy: async () => "linux",
            createProvider: async () => ({
                read: async () => ({ status: "missing" }),
                enumerate: async () => [],
            }),
        })
        const result = await service.createCredentialProfile({
            kind: "rest", id: "api", provider: "linux", fields: { authorization: "synthetic" },
        })
        expect(result).toMatchObject({ ok: false, error: { code: "provider_unavailable" } })
    })

    test.serial("creates, updates, and deletes global text profiles in a Git-backed root without exposing their values", async (): Promise<void> => {
        if (process.platform === "win32") return
        const root = mkdtempSync(join(tmpdir(), "autochamber-profile-"))
        const previous = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = root
        const file = join(root, "autocode.jsonc")
        const secret = "config-profile-canary"
        try {
            chmodSync(root, 0o700)
            mkdirSync(join(root, ".git"))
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

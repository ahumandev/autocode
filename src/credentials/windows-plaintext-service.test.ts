import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PROCESS_PATH = fileURLToPath(new URL("./windows-process.ts", import.meta.url))
const PLAINTEXT_PATH = fileURLToPath(new URL("./plaintext.ts", import.meta.url))
const CONFIG_PATH = fileURLToPath(new URL("../config.ts", import.meta.url))
const HANDLERS_PATH = fileURLToPath(new URL("../autochamber/service/handlers.ts", import.meta.url))
const SETTINGS_PATH = fileURLToPath(new URL("../autochamber/settings.ts", import.meta.url))

test("Windows text service writes guarded global config and reads legacy profiles", async (): Promise<void> => {
    const source = `
        import { expect, mock } from "bun:test"
        import { createHash } from "node:crypto"
        const warnings = []
        const originalWarn = console.warn
        console.warn = (...args) => { warnings.push(args) }
        try {
        const path = await import("node:path")
        mock.module("node:path", () => ({ ...path, ...path.win32, win32: path.win32, posix: path.posix, default: path.win32 }))
        const childProcess = await import("node:child_process")
        mock.module("node:child_process", () => ({
            ...childProcess, spawn() { throw new Error("Native process forbidden") },
        }))
        const config = await import(${JSON.stringify(CONFIG_PATH)})
        let policy = "text"
        mock.module(${JSON.stringify(CONFIG_PATH)}, () => ({
            ...config, async loadAutocodeConfigDetails() {
                return { config: { credentials: { provider: policy } }, candidates: [] }
            },
        }))
        Object.defineProperty(process, "platform", { value: "win32" })
        process.env.OPENCODE_CONFIG_DIR = "C:\\\\Synthetic"
        const { WindowsCredentialProcessError } = await import(${JSON.stringify(PROCESS_PATH)})
        const sid = "S-1-5-21-123"
        const luid = "0000000000000001"
        const configPath = "C:\\\\Synthetic\\\\autocode.jsonc"
        const legacyPath = "C:\\\\Synthetic\\\\credentials\\\\profiles.json"
        let identitySid = sid
        let identityLuid = luid
        let helperSid = sid
        let helperLuid = luid
        let configRaw = Buffer.from('{\\n // private fixture comment\\n "autocode": { "credentials": { "provider": "text" } }\\n}\\n')
        let legacyRaw
        let mode = "ok"
        const calls = []
        const hash = bytes => createHash("sha256").update(bytes).digest("hex").toUpperCase()
        const currentStamp = () => configRaw === undefined ? "missing" : hash(configRaw)
        mock.module(${JSON.stringify(PROCESS_PATH)}, () => ({
            WindowsCredentialProcessError,
            async runWindowsCredentialOperation(request, options = {}) {
                calls.push({ request, options })
                if (request.operation === "profile-identity")
                    return { version: 1, status: "ok", profileSid: identitySid, authenticationId: identityLuid }
                if (options.expectedSid !== helperSid || request.authenticationId !== helperLuid)
                    throw new WindowsCredentialProcessError("denied")
                if (request.operation === "profile-config-read") {
                    expect(request.path).toBe(configPath)
                    if (mode === "config-denied") throw new WindowsCredentialProcessError("denied")
                    if (configRaw === undefined) return { version: 1, status: "missing", nativeCode: 2 }
                    return { version: 1, status: "ok", payload: configRaw.toString("base64"),
                        stamp: mode === "bad-config-stamp" ? "A".repeat(64) : hash(configRaw) }
                }
                if (request.operation === "profile-file-read") {
                    expect(request.path).toBe(legacyPath)
                    if (mode === "legacy-denied") throw new WindowsCredentialProcessError("denied")
                    if (legacyRaw === undefined) return { version: 1, status: "missing", nativeCode: 2 }
                    return { version: 1, status: "ok", payload: legacyRaw.toString("base64"),
                        stamp: mode === "bad-legacy-stamp" ? "A".repeat(64) : hash(legacyRaw) }
                }
                if (request.operation === "profile-config-write") {
                    expect(request.path).toBe(configPath)
                    if (mode === "config-write-drift") {
                        configRaw = Buffer.from(configRaw.toString("utf8") + "\\n// concurrent change\\n")
                    }
                    if (request.expectedStamp !== currentStamp()) throw new WindowsCredentialProcessError("denied")
                    configRaw = Buffer.from(request.payload, "base64")
                    return { version: 1, status: "ok" }
                }
                throw new Error("Unexpected helper operation")
            },
        }))
        const plaintext = await import(${JSON.stringify(PLAINTEXT_PATH)})
        mock.module(${JSON.stringify(PLAINTEXT_PATH)}, () => ({
            ...plaintext, async resolvePlaintextCredentialStorePath() { return legacyPath },
        }))
        const { createAutoChamberServiceHandlers } = await import(${JSON.stringify(HANDLERS_PATH)})
        const { settingsScopeId } = await import(${JSON.stringify(SETTINGS_PATH)})
        const handlers = createAutoChamberServiceHandlers({ projects: [] })
        const scopeId = settingsScopeId(configPath)
        const writes = () => calls.filter(item => item.request.operation === "profile-config-write")
        const input = { kind: "rest", id: "api", provider: "text", scopeId,
            fields: { authorization: "synthetic-secret-canary" }, confirmPlaintext: true }
        const listing = await handlers.listProfiles()
        expect(listing.data.providers.find(item => item.provider === "text"))
            .toMatchObject({ unavailable: false, readOnly: false })
        expect((await handlers.createProfile({ ...input, confirmPlaintext: false })).body.error.code)
            .toBe("plaintext_confirmation_required")
        const originalStamp = currentStamp()
        const created = await handlers.createProfile(input)
        expect(created.ok).toBe(true)
        expect(writes()).toHaveLength(1)
        expect(writes()[0]).toMatchObject({ request: { operation: "profile-config-write", expectedStamp: originalStamp,
            authenticationId: luid }, options: { expectedSid: sid } })
        expect(configRaw.toString("utf8")).toContain("synthetic-secret-canary")
        expect(configRaw.toString("utf8")).toContain("// private fixture comment")
        expect(JSON.stringify(created)).not.toContain("synthetic-secret-canary")
        expect(JSON.stringify(created)).not.toContain(currentStamp())
        expect((await handlers.createProfile(input)).body.error.code).toBe("duplicate_profile")
        const update = { kind: "rest", id: "api", provider: "text", scopeId, revision: created.data.revision,
            confirmPlaintext: true, fields: { authorization: { op: "set", value: "synthetic-rotated-canary" } } }
        configRaw = Buffer.from(configRaw.toString("utf8") + "\\n// external change\\n")
        expect((await handlers.patchProfile(update)).body.error.code).toBe("stale_revision")
        const refreshed = await handlers.listProfiles()
        const current = refreshed.data.profiles.find(item => item.id === "API")
        expect(JSON.stringify(refreshed)).not.toContain("synthetic-secret-canary")
        expect(JSON.stringify(refreshed)).not.toContain(currentStamp())
        const updated = await handlers.patchProfile({ ...update, revision: current.revision })
        expect(updated.ok).toBe(true)
        expect((await handlers.patchProfile({ ...update, revision: current.revision })).body.error.code).toBe("stale_revision")
        expect(JSON.stringify(updated)).not.toContain("synthetic-rotated-canary")
        legacyRaw = Buffer.from(JSON.stringify({ version: 1, profiles: { rest: { LEGACY: { authorization: "legacy-canary" } } } }))
        const withLegacy = await handlers.listProfiles()
        const legacy = withLegacy.data.profiles.find(item => item.id === "LEGACY")
        expect(legacy).toMatchObject({ provider: "text", readOnly: true, configured: { authorization: true } })
        expect(legacy.revision).toBeUndefined()
        expect(JSON.stringify(withLegacy)).not.toContain("legacy-canary")
        expect((await handlers.createProfile({ ...input, id: "legacy" })).body.error.code).toBe("duplicate_profile")
        const legacyDocument = JSON.parse(legacyRaw.toString("utf8"))
        legacyDocument.profiles.rest.API = { authorization: "shadow-canary" }
        legacyRaw = Buffer.from(JSON.stringify(legacyDocument))
        const shadowed = await handlers.listProfiles()
        expect(shadowed.data.profiles.find(item => item.id === "API").readOnly).toBe(true)
        expect((await handlers.deleteProfile({
            kind: "rest", id: "api", provider: "text", scopeId, revision: updated.data.revision, confirm: true,
        })).body.error.code).toBe("profile_shadowed")
        delete legacyDocument.profiles.rest.API
        legacyRaw = Buffer.from(JSON.stringify(legacyDocument))
        const removed = await handlers.deleteProfile({
            kind: "rest", id: "api", provider: "text", scopeId, revision: updated.data.revision, confirm: true,
        })
        expect(removed.ok).toBe(true)
        expect(configRaw.toString("utf8")).not.toContain("synthetic-rotated-canary")
        expect(JSON.parse(legacyRaw.toString("utf8")).profiles.rest.LEGACY.authorization).toBe("legacy-canary")
        const beforeFailures = writes().length
        for (const [failure, category] of [
            ["config-denied", "unknown"], ["bad-config-stamp", "unknown"],
            ["legacy-denied", "denied"], ["bad-legacy-stamp", "failed"],
        ]) {
            mode = failure
            const result = await handlers.listProfiles()
            expect(result.data.providers.find(item => item.provider === "text"))
                .toMatchObject({ unavailable: true, readOnly: true })
            expect(warnings.splice(0)).toEqual([["autocode: credential inventory text failed: " + category]])
            expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
            expect(warnings.splice(0)).toEqual([["autocode: credential inventory text failed: " + category]])
        }
        mode = "ok"
        const stableLegacy = legacyRaw
        legacyRaw = Buffer.from('{"version":1,"profiles":{},"profiles":{}}')
        expect((await handlers.createProfile({ ...input, id: "malformed" })).body.error.code).toBe("provider_unavailable")
        expect(warnings.splice(0)).toEqual([["autocode: credential inventory text failed: invalid"]])
        legacyRaw = stableLegacy
        helperLuid = "0000000000000002"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        expect(warnings.splice(0)).toEqual([["autocode: credential inventory text failed: unknown"]])
        helperLuid = luid
        identityLuid = "0000000000000002"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        identityLuid = luid
        identitySid = "S-1-5-21-456"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        identitySid = sid
        expect(writes()).toHaveLength(beforeFailures)
        mode = "config-write-drift"
        expect((await handlers.createProfile({ ...input, id: "drift" })).body.error.code).toBe("partial_write")
        mode = "ok"
        expect(configRaw.toString("utf8")).not.toContain("synthetic-secret-canary")
        const guarded = calls.filter(item => ["profile-config-read", "profile-config-write", "profile-file-read"].includes(item.request.operation))
        expect(guarded.every(item => item.options.expectedSid === sid && item.request.authenticationId === luid)).toBe(true)
        expect(calls.some(item => ["file-write", "file-read", "profile-file-write", "write"].includes(item.request.operation))).toBe(false)
        expect(warnings).toEqual([])
        } finally {
            console.warn = originalWarn
        }
    `
    const directory = await mkdtemp(join(tmpdir(), "autocode-plaintext-mock-"))
    try {
        const script = join(directory, "plaintext-mock.mjs")
        await writeFile(script, source)
        const env = {
            HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
            TEMP: directory, TMP: directory, TMPDIR: directory,
            ...(process.platform === "win32" ? { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" } : {}),
        }
        const child = Bun.spawn([process.execPath, "--no-env-file", script], {
            cwd: directory, env, stdout: "pipe", stderr: "pipe",
        })
        const [exitCode, stdout, stderr] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
        expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: "" })
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}, 20_000)

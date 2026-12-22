import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PROCESS = fileURLToPath(new URL("../credentials/windows-process.ts", import.meta.url))
const PLAINTEXT = fileURLToPath(new URL("../credentials/plaintext.ts", import.meta.url))
const CONFIG = fileURLToPath(new URL("../config.ts", import.meta.url))
const WRITER = fileURLToPath(new URL("../credentials/config-profile-writer.ts", import.meta.url))
const INVENTORY = fileURLToPath(new URL("../credentials/windows-split-inventory.ts", import.meta.url))
const SERVICE = fileURLToPath(new URL("./credentials.ts", import.meta.url))

test("Windows text profiles use pinned config writes and retain legacy profiles read-only", async (): Promise<void> => {
    const source = `
        import { expect, mock } from "bun:test"
        import { createHash } from "node:crypto"
        const warnings = []
        const originalWarn = console.warn
        console.warn = (...args) => { warnings.push(args) }
        try {
        const childProcess = await import("node:child_process")
        mock.module("node:child_process", () => ({ ...childProcess, spawn() { throw new Error("Native process forbidden") } }))
        const config = await import(${JSON.stringify(CONFIG)})
        let policy = "text"
        mock.module(${JSON.stringify(CONFIG)}, () => ({
            ...config, async loadAutocodeConfigDetails() { return { config: { credentials: { provider: policy } }, candidates: [] } },
        }))
        Object.defineProperty(process, "platform", { value: "win32" })
        const { WindowsCredentialProcessError } = await import(${JSON.stringify(PROCESS)})
        const pin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
        let identity = pin
        let legacy = { version: 1, profiles: {} }
        let configDocument = { autocode: { credentials: { provider: "text" } } }
        let denied = false
        let badStamp = false
        const calls = []
        const hash = bytes => createHash("sha256").update(bytes).digest("hex").toUpperCase()
        const configBytes = () => Buffer.from(JSON.stringify(configDocument))
        const revision = () => hash(configBytes()).toLowerCase()
        mock.module(${JSON.stringify(PROCESS)}, () => ({
            WindowsCredentialProcessError,
            async runWindowsCredentialOperation(request, options = {}) {
                calls.push({ request, options })
                if (request.operation === "profile-identity") return { version: 1, status: "ok", profileSid: identity.sid, authenticationId: identity.authenticationId }
                expect(options.expectedSid).toBe(pin.sid)
                expect(request.authenticationId).toBe(pin.authenticationId)
                if (denied) throw new WindowsCredentialProcessError("denied")
                if (request.operation === "profile-config-read") {
                    expect(request.path).toBe("C:\\\\Synthetic\\\\autocode.jsonc")
                    const bytes = configBytes()
                    return { version: 1, status: "ok", payload: bytes.toString("base64"), stamp: badStamp ? "A".repeat(64) : hash(bytes) }
                }
                if (request.operation === "profile-file-read") {
                    const bytes = Buffer.from(JSON.stringify(legacy))
                    return { version: 1, status: "ok", payload: bytes.toString("base64"), stamp: hash(bytes) }
                }
                throw new Error("Unexpected helper operation")
            },
        }))
        const plaintext = await import(${JSON.stringify(PLAINTEXT)})
        mock.module(${JSON.stringify(PLAINTEXT)}, () => ({
            ...plaintext, async resolvePlaintextCredentialStorePath() { return "C:\\\\Synthetic\\\\credentials\\\\profiles.json" },
            async resolveTextCredentialStorePath({ expectedSid }) {
                expect(expectedSid).toBe(pin.sid)
                return "C:\\\\Synthetic\\\\credentials\\\\profiles.json"
            },
        }))
        const writer = await import(${JSON.stringify(WRITER)})
        const writes = []
        mock.module(${JSON.stringify(WRITER)}, () => ({
            ...writer,
            async readConfigProfileRevision(actual) { expect(actual).toEqual(pin); if (denied) throw new Error("denied"); return revision() },
            async setConfigProfile(target, fields, expected, actual) {
                expect(actual).toEqual(pin)
                expect(expected).toBe(revision())
                writes.push({ target, expected })
                const credentials = configDocument.autocode.credentials
                credentials.text ??= {}
                credentials.text[target.kind] ??= {}
                credentials.text[target.kind][target.id] = { ...fields }
                return { status: "written", revision: revision() }
            },
            async deleteConfigProfile(target, expected, actual) {
                expect(actual).toEqual(pin)
                expect(expected).toBe(revision())
                writes.push({ target, expected })
                delete configDocument.autocode.credentials.text[target.kind][target.id]
                return { status: "written", revision: revision() }
            },
        }))
        mock.module(${JSON.stringify(INVENTORY)}, () => ({
            async inventoryWindowsSplitProfiles(actual) {
                expect(actual).toEqual(pin)
                return { status: "ok", configRevision: revision(), profiles: [] }
            },
        }))
        const { createCredentialProfileService } = await import(${JSON.stringify(SERVICE)})
        const service = createCredentialProfileService()
        const input = { kind: "rest", id: "api", provider: "text", expectedPolicy: "text",
            fields: { authorization: "text-secret-canary" }, confirmPlaintext: true }
        const initial = await service.listCredentialProfiles()
        expect(initial.ok).toBe(true)
        expect(initial.data.createDestination).toBe("text")
        const created = await service.createCredentialProfile(input)
        expect(created.ok).toBe(true)
        expect(JSON.stringify(created)).not.toContain("text-secret-canary")
        expect(configDocument.autocode.credentials.text.rest.API.authorization).toBe("text-secret-canary")
        configDocument.autocode.marker = "external"
        const stale = { kind: "rest", id: "api", provider: "text", revision: created.data.revision,
            fields: { authorization: { op: "set", value: "rotated-canary" } }, confirmPlaintext: true }
        expect((await service.updateCredentialProfile(stale)).error.code).toBe("stale_revision")
        const refreshed = await service.listCredentialProfiles()
        const update = { ...stale, revision: refreshed.data.profiles.find(item => item.id === "API").revision }
        const updated = await service.updateCredentialProfile(update)
        expect(updated.ok).toBe(true)
        expect((await service.updateCredentialProfile(update)).error.code).toBe("stale_revision")
        legacy = { version: 1, profiles: { rest: { LEGACY: { authorization: "legacy-secret-canary" } } } }
        const listing = await service.listCredentialProfiles()
        const row = listing.data.profiles.find(item => item.id === "LEGACY")
        expect(row.readOnly).toBe(true)
        expect(row.revision).toBeUndefined()
        expect(JSON.stringify(listing)).not.toContain("legacy-secret-canary")
        expect((await service.createCredentialProfile({ ...input, id: "legacy" })).error.code).toBe("duplicate_profile")
        legacy.profiles.rest.API = { authorization: "shadow-canary" }
        const shadowed = await service.listCredentialProfiles()
        expect(shadowed.data.profiles.find(item => item.id === "API").readOnly).toBe(true)
        expect((await service.deleteCredentialProfile({ kind: "rest", id: "api", provider: "text",
            revision: updated.data.revision, confirm: true })).error.code).toBe("profile_shadowed")
        delete legacy.profiles.rest.API
        const removed = await service.deleteCredentialProfile({ kind: "rest", id: "api", provider: "text", revision: updated.data.revision, confirm: true })
        expect(removed.ok).toBe(true)
        expect(writes).toHaveLength(3)
        expect(calls.some(item => item.request.operation === "profile-file-write")).toBe(false)
        policy = "auto"
        const automatic = await service.listCredentialProfiles()
        expect(automatic.data.createDestination).toBe("windows")
        expect(automatic.data.providers.find(item => item.provider === "text")).toMatchObject({ unavailable: false, readOnly: false })
        denied = true
        const unavailable = await service.listCredentialProfiles()
        expect(unavailable.data.providers.find(item => item.provider === "text")).toMatchObject({ unavailable: true })
        denied = false
        badStamp = true
        const corrupt = await service.listCredentialProfiles()
        expect(corrupt.data.providers.find(item => item.provider === "text")).toMatchObject({ unavailable: true })
        badStamp = false
        identity = { ...pin, authenticationId: "0000000000000002" }
        expect((await service.createCredentialProfile({ ...input, id: "drift" })).error.code).toBe("provider_unavailable")
        expect(writes).toHaveLength(3)
        expect(warnings).toEqual([
            ["autocode: credential inventory text failed: unknown"],
            ["autocode: credential inventory text failed: unknown"],
        ])
        } finally {
            console.warn = originalWarn
        }
    `
    const directory = await mkdtemp(join(tmpdir(), "autochamber-windows-text-"))
    try {
        const script = join(directory, "test.mjs")
        await writeFile(script, source)
        const env = {
            HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
            TEMP: directory, TMP: directory, TMPDIR: directory,
            ...(process.platform === "win32" ? { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" } : {}),
        }
        const child = Bun.spawn([process.execPath, "--no-env-file", script], { cwd: directory, env, stdout: "pipe", stderr: "pipe" })
        const [exitCode, stdout, stderr] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
        expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: "" })
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}, 20_000)

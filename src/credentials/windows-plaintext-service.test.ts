import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PROCESS_PATH = fileURLToPath(new URL("./windows-process.ts", import.meta.url))
const PLAINTEXT_PATH = fileURLToPath(new URL("./plaintext.ts", import.meta.url))
const CONFIG_PATH = fileURLToPath(new URL("../config.ts", import.meta.url))
const HANDLERS_PATH = fileURLToPath(new URL("../autochamber/service/handlers.ts", import.meta.url))

test("default Windows plaintext service uses pinned synthetic snapshots and guarded writes", async (): Promise<void> => {
    const source = `
        import { expect, mock } from "bun:test"
        import { createHash } from "node:crypto"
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
        const { WindowsCredentialProcessError } = await import(${JSON.stringify(PROCESS_PATH)})
        const sid = "S-1-5-21-123"
        const luid = "0000000000000001"
        const path = "C:\\\\Synthetic\\\\credentials\\\\profiles.json"
        let identitySid = sid
        let identityLuid = luid
        let helperSid = sid
        let helperLuid = luid
        let raw
        let mode = "ok"
        const calls = []
        const native = new Map()
        const hash = bytes => createHash("sha256").update(bytes).digest("hex").toUpperCase()
        const currentStamp = () => raw === undefined ? "missing" : hash(raw)
        mock.module(${JSON.stringify(PROCESS_PATH)}, () => ({
            WindowsCredentialProcessError,
            async runWindowsCredentialOperation(request, options = {}) {
                calls.push({ request, options })
                if (request.operation === "profile-identity")
                    return { version: 1, status: "ok", profileSid: identitySid, authenticationId: identityLuid }
                if (options.expectedSid !== helperSid || request.authenticationId !== helperLuid)
                    throw new WindowsCredentialProcessError("denied")
                if (request.operation === "profile-enumerate") {
                    const prefix = "AutoCode/v1/" + request.kind + "/"
                    return { version: 1, status: "ok", ids: [...native.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)) }
                }
                if (request.operation === "profile-read") {
                    const value = native.get(request.target)
                    return value === undefined ? { version: 1, status: "missing", nativeCode: 1168 }
                        : { version: 1, status: "ok", payload: value, stamp: hash(Buffer.from(value)) }
                }
                if (request.operation === "profile-file-read") {
                    expect(request.path).toBe(path)
                    if (mode === "read-error") throw new WindowsCredentialProcessError("denied")
                    if (raw === undefined) return { version: 1, status: "missing", nativeCode: 2 }
                    return { version: 1, status: "ok", payload: raw.toString("base64"),
                        stamp: mode === "bad-stamp" ? "A".repeat(64) : hash(raw) }
                }
                if (request.operation === "profile-file-write") {
                    expect(request.path).toBe(path)
                    if (mode === "locked") throw new WindowsCredentialProcessError("locked")
                    if (mode === "pin-drift-write") {
                        helperLuid = "0000000000000002"
                        throw new WindowsCredentialProcessError("denied")
                    }
                    if (mode === "timeout") {
                        const error = new WindowsCredentialProcessError("failed")
                        Object.defineProperty(error, "outcomeUnknown", { value: true })
                        throw error
                    }
                    if (mode === "drift") raw = Buffer.from(JSON.stringify({ version: 1, profiles: { rest: { OTHER: { authorization: "synthetic-other" } } } }))
                    if (request.expectedStamp !== currentStamp()) throw new WindowsCredentialProcessError("denied")
                    raw = Buffer.from(request.payload, "base64")
                    return { version: 1, status: "ok" }
                }
                throw new Error("Unexpected helper operation")
            },
        }))
        const plaintext = await import(${JSON.stringify(PLAINTEXT_PATH)})
        mock.module(${JSON.stringify(PLAINTEXT_PATH)}, () => ({
            ...plaintext, async resolvePlaintextCredentialStorePath() { return path },
        }))
        const { createAutoChamberServiceHandlers } = await import(${JSON.stringify(HANDLERS_PATH)})
        const handlers = createAutoChamberServiceHandlers({ projects: [] })
        const writes = () => calls.filter(item => item.request.operation === "profile-file-write")
        const reads = () => calls.filter(item => item.request.operation === "profile-file-read")
        const input = { kind: "rest", id: "api", provider: "text",
            fields: { authorization: "synthetic-secret" }, confirmPlaintext: true }
        const listing = await handlers.listProfiles()
        expect(listing.data.providers.find(item => item.provider === "text"))
            .toMatchObject({ unavailable: false, readOnly: false })
        expect((await handlers.createProfile({ ...input, confirmPlaintext: false })).body.error.code)
            .toBe("plaintext_confirmation_required")
        expect(writes()).toHaveLength(0)
        const created = await handlers.createProfile(input)
        expect(created.ok).toBe(true)
        expect(writes()).toHaveLength(1)
        expect(writes()[0]).toMatchObject({ request: { operation: "profile-file-write", expectedStamp: "missing",
            authenticationId: luid }, options: { expectedSid: sid } })
        expect(JSON.parse(raw.toString("utf8")).profiles.rest.API.authorization).toBe("synthetic-secret")
        expect(JSON.stringify(created)).not.toContain("synthetic-secret")
        expect(JSON.stringify(created)).not.toContain(hash(raw))
        expect((await handlers.createProfile(input)).body.error.code).toBe("duplicate_profile")
        raw = Buffer.from(" \\n" + raw.toString("utf8"))
        const firstHash = hash(raw)
        const update = { kind: "rest", id: "api", provider: "text", revision: created.data.revision,
            confirm: true, confirmPlaintext: true, fields: { authorization: { op: "set", value: "synthetic-rotated" } } }
        expect((await handlers.patchProfile({ ...update, confirm: false })).body.error.code).toBe("confirmation_required")
        expect((await handlers.patchProfile({ ...update, confirmPlaintext: false })).body.error.code).toBe("plaintext_confirmation_required")
        const updated = await handlers.patchProfile(update)
        expect(updated.ok).toBe(true)
        expect(writes().at(-1).request.expectedStamp).toBe(firstHash)
        expect((await handlers.patchProfile(update)).body.error.code).toBe("stale_revision")
        expect(JSON.stringify(await handlers.listProfiles())).not.toContain("synthetic-rotated")
        expect(JSON.stringify(await handlers.listProfiles())).not.toContain(hash(raw))
        policy = "text"
        expect((await handlers.listProfiles()).data.providers.find(item => item.provider === "text"))
            .toMatchObject({ unavailable: false, readOnly: false })
        expect((await handlers.createProfile({ ...input, id: "policy_plain" })).ok).toBe(true)
        policy = "auto"
        native.set("AutoCode/v1/rest/COLLISION", JSON.stringify({ version: 1, kind: "rest", fields: { authorization: "synthetic-native" } }))
        expect((await handlers.createProfile({ ...input, id: "collision" })).body.error.code).toBe("provider_unavailable")
        policy = "windows"
        expect((await handlers.createProfile({ ...input, id: "policy" })).body.error.code).toBe("provider_not_allowed")
        policy = "text"
        const beforeFailures = writes().length
        const stableRaw = raw
        raw = Buffer.from('{"version":1,"profiles":{},"profiles":{}}')
        expect((await handlers.createProfile({ ...input, id: "malformed" })).body.error.code).toBe("provider_unavailable")
        raw = stableRaw
        for (const failure of ["read-error", "bad-stamp"]) {
            mode = failure
            expect((await handlers.listProfiles()).data.providers.find(item => item.provider === "text"))
                .toMatchObject({ unavailable: true, readOnly: true })
            expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        }
        mode = "ok"
        helperLuid = "0000000000000002"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        helperLuid = luid
        helperSid = "S-1-5-21-456"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        helperSid = sid
        identityLuid = "0000000000000002"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        identityLuid = luid
        identitySid = "S-1-5-21-456"
        expect((await handlers.createProfile({ ...input, id: "blocked" })).body.error.code).toBe("provider_unavailable")
        identitySid = sid
        expect(writes()).toHaveLength(beforeFailures)
        mode = "pin-drift-write"
        const beforePinDrift = writes().length
        expect((await handlers.createProfile({ ...input, id: "pin_drift" })).body.error.code).toBe("write_failed")
        expect(writes()).toHaveLength(beforePinDrift + 1)
        helperLuid = luid
        mode = "locked"
        expect((await handlers.createProfile({ ...input, id: "locked" })).body.error.code).toBe("write_failed")
        mode = "timeout"
        const beforeTimeout = writes().length
        expect((await handlers.createProfile({ ...input, id: "timeout" })).body.error.code).toBe("write_failed")
        expect(writes()).toHaveLength(beforeTimeout + 1)
        expect(calls.at(-1).request.operation).toBe("profile-file-write")
        mode = "drift"
        const beforeDrift = writes().length
        expect((await handlers.createProfile({ ...input, id: "drift" })).body.error.code).toBe("write_failed")
        expect(writes()).toHaveLength(beforeDrift + 1)
        expect(JSON.parse(raw.toString("utf8")).profiles.rest.DRIFT).toBeUndefined()
        expect(reads().every(item => item.options.expectedSid === sid && item.request.authenticationId === luid)).toBe(true)
        expect(writes().every(item => item.options.expectedSid === sid && item.request.authenticationId === luid)).toBe(true)
        expect(calls.some(item => ["file-write", "file-read", "write"].includes(item.request.operation))).toBe(false)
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

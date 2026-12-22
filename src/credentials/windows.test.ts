import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { CredentialError } from "./types"
import { WindowsCredentialProcessError } from "./windows-process"

const WINDOWS_PATH = fileURLToPath(new URL("./windows.ts", import.meta.url))
const PROCESS_PATH = fileURLToPath(new URL("./windows-process.ts", import.meta.url))
const TYPES_PATH = fileURLToPath(new URL("./types.ts", import.meta.url))
const SERVICE_PATH = fileURLToPath(new URL("../autochamber/credentials.ts", import.meta.url))
const PLAINTEXT_PATH = fileURLToPath(new URL("./plaintext.ts", import.meta.url))
const PROVISION_PATH = fileURLToPath(new URL("./provision.ts", import.meta.url))
const HANDLERS_PATH = fileURLToPath(new URL("../autochamber/service/handlers.ts", import.meta.url))
const SETTINGS_PATH = fileURLToPath(new URL("../autochamber/settings.ts", import.meta.url))
const CONFIG_PATH = fileURLToPath(new URL("../config.ts", import.meta.url))
const SECRET = "synthetic-windows-credential-test-canary"

describe("Windows credential provider with fake transport", (): void => {
    test("strict helper source retains guards against filtered native targets", async (): Promise<void> => {
        const helper = await readFile(new URL("./windows-credentials.ps1", import.meta.url), "utf8")
        expect(helper).toContain('operation == "enumerate-strict"')
        expect(helper).toContain('CredEnumerate(strict ? null : prefix + "*", 0, out count, out credentials)')
        expect(helper).toContain("!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)")
        expect(helper).toContain('credential.Type != GenericCredential || !target.StartsWith(prefix, StringComparison.Ordinal)')
        expect(helper).toMatch(/!seen\.Add\(id\)\)\s*\{\s*if \(strict\)\s*throw new Failure\("invalid"\)/)
        expect(helper).toContain("if (count > MaximumCredentials")
    })

    test("handler default Windows profile path uses pinned guarded writes with fake native process", async (): Promise<void> => {
        const source = `
            import { expect, mock } from "bun:test"
            import { createHash } from "node:crypto"
            const warnings = []
            console.warn = message => warnings.push(String(message))
            const childProcess = await import("node:child_process")
            const fs = await import("node:fs/promises")
            const path = await import("node:path")
            if (process.platform !== "win32") {
                mock.module("node:path", () => ({ ...path, ...path.win32, default: path.win32, win32: path.win32, posix: path.posix }))
            }
            const config = await import(${JSON.stringify(CONFIG_PATH)})
            const { WindowsCredentialProcessError } = await import(${JSON.stringify(PROCESS_PATH)})
            mock.module("node:child_process", () => ({
                ...childProcess,
                spawn() { throw new Error("Native process launch forbidden") },
            }))
            mock.module("node:fs/promises", () => ({
                ...fs,
                async lstat() { throw Object.assign(new Error("synthetic missing path"), { code: "ENOENT" }) },
            }))
            mock.module(${JSON.stringify(CONFIG_PATH)}, () => ({
                ...config,
                async loadAutocodeConfigDetails() {
                    return { config: { credentials: { provider: "windows" } }, candidates: [] }
                },
            }))
            Object.defineProperty(process, "platform", { value: "win32" })
            const sid = "S-1-5-21-123"
            const luid = "0000000000000001"
            let observedSid = sid
            let observedLuid = luid
            let scanMode = "valid"
            let failWrite = false
            const stored = new Map()
            const pairs = new Map()
            let configContents
            const calls = []
            const stamp = raw => createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase()
            mock.module(${JSON.stringify(PROCESS_PATH)}, () => ({
                WindowsCredentialProcessError,
                async runWindowsCredentialOperation(request, options = {}) {
                    calls.push({ request, options })
                    if (request.operation === "profile-identity") {
                        return { version: 1, status: "ok", profileSid: observedSid, authenticationId: observedLuid }
                    }
                    if (request.operation === "profile-file-read") {
                        expect(options.expectedSid).toBe(sid)
                        expect(request.authenticationId).toBe(luid)
                        return { version: 1, status: "missing", nativeCode: 2 }
                    }
                    if (request.operation === "file-write") throw new Error("Plaintext fallback forbidden")
                    if (options.expectedSid !== observedSid || request.authenticationId !== observedLuid) {
                        throw new WindowsCredentialProcessError("denied")
                    }
                    if (request.operation === "profile-config-read") {
                        return configContents === undefined ? { version: 1, status: "missing", nativeCode: 2 }
                            : { version: 1, status: "ok", payload: Buffer.from(configContents).toString("base64"), stamp: stamp(configContents) }
                    }
                    if (request.operation === "profile-config-write") {
                        if (failWrite || request.expectedStamp !== (configContents === undefined ? "missing" : stamp(configContents))) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        configContents = Buffer.from(request.payload, "base64").toString("utf8")
                        return { version: 1, status: "ok" }
                    }
                    if (request.operation === "profile-pair-enumerate") {
                        const prefix = "AutoCode/v2/" + request.kind + "/"
                        return { version: 1, status: "ok", ids: [...pairs.keys()]
                            .filter(target => target.startsWith(prefix)).map(target => target.slice(prefix.length)) }
                    }
                    if (request.operation === "profile-pair-read") {
                        const pair = pairs.get(request.target)
                        return pair === undefined ? { version: 1, status: "missing", nativeCode: 1168 }
                            : { version: 1, status: "ok", ...pair, stamp: stamp(JSON.stringify(pair)) }
                    }
                    if (request.operation === "profile-pair-write" || request.operation === "profile-pair-delete") {
                        const current = pairs.get(request.target)
                        if (failWrite || request.expectedStamp !== (current === undefined ? "missing" : stamp(JSON.stringify(current)))) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        if (request.operation === "profile-pair-delete") pairs.delete(request.target)
                        else pairs.set(request.target, {
                            ...(request.username === undefined ? {} : { username: request.username }),
                            ...(request.password === undefined ? {} : { password: request.password }),
                        })
                        return { version: 1, status: "ok" }
                    }
                    if (request.operation === "profile-file-write") throw new WindowsCredentialProcessError("denied")
                    if (request.operation === "profile-enumerate") {
                        if (request.kind === "rest" && scanMode === "failure") throw new WindowsCredentialProcessError("failed")
                        if (request.kind === "rest" && scanMode === "unverified") {
                            return { version: 1, status: "ok", ids: ["BAD", "BAD"] }
                        }
                        const prefix = "AutoCode/v1/" + request.kind + "/"
                        return { version: 1, status: "ok", ids: [...stored.keys()]
                            .filter(target => target.startsWith(prefix)).map(target => target.slice(prefix.length)) }
                    }
                    if (request.operation === "profile-read" || request.operation === "profile-raw-read") {
                        const payload = stored.get(request.target)
                        return payload === undefined ? { version: 1, status: "missing", nativeCode: 1168 }
                            : { version: 1, status: "ok", payload, stamp: stamp(payload) }
                    }
                    if (request.operation === "profile-write") {
                        if (failWrite) throw new WindowsCredentialProcessError("denied")
                        const current = stored.get(request.target)
                        if (request.expectedStamp !== (current === undefined ? "missing" : stamp(current))) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        stored.set(request.target, request.payload)
                        return { version: 1, status: "ok" }
                    }
                    throw new Error("Unexpected native operation")
                },
            }))
            const { createAutoChamberServiceHandlers } = await import(${JSON.stringify(HANDLERS_PATH)})
            const { settingsScopeId } = await import(${JSON.stringify(SETTINGS_PATH)})
            const handlers = createAutoChamberServiceHandlers({ projects: [] })
            const scopeId = settingsScopeId(path.win32.join(process.env.OPENCODE_CONFIG_DIR, "autocode.jsonc"))
            const writes = () => calls.filter(item => item.request.operation === "profile-pair-write")
            const input = { kind: "db", id: "api", provider: "windows", scopeId,
                fields: { connection: "postgres://localhost/example", username: "synthetic-user", password: "synthetic-password" } }
            const listing = await handlers.listProfiles()
            expect(listing.ok).toBe(true)
            expect(listing.data.providers.find(item => item.provider === "windows")).toMatchObject({ unavailable: false, readOnly: false })
            const scans = calls.filter(item => item.request.operation === "profile-enumerate")
            expect(new Set(scans.map(item => item.request.kind))).toEqual(new Set(["db", "rest", "ssh"]))
            expect(scans.every(item => item.options.expectedSid === sid && item.request.authenticationId === luid)).toBe(true)
            expect(calls.some(item => item.request.operation === "profile-config-read")).toBe(true)
            const created = await handlers.createProfile(input)
            expect(created.ok).toBe(true)
            expect(writes().at(-1)).toMatchObject({
                options: { expectedSid: sid },
                request: { operation: "profile-pair-write", target: "AutoCode/v2/db/API", authenticationId: luid, expectedStamp: "missing" },
            })
            expect(pairs.get("AutoCode/v2/db/API")).toEqual({ username: "synthetic-user", password: "synthetic-password" })
            expect(JSON.parse(configContents).autocode.credentials.windows.db.API).toEqual({ connection: "postgres://localhost/example" })
            expect(configContents).not.toContain("synthetic-password")
            expect(stored.has("AutoCode/v1/db/API")).toBe(false)
            const catalog = await handlers.listProfiles()
            expect(catalog.data.profiles).toMatchObject([{ id: "API", provider: "windows", readOnly: false, unavailable: false }])
            const priorStamp = stamp(JSON.stringify(pairs.get("AutoCode/v2/db/API")))
            const update = { kind: "db", id: "api", provider: "windows", scopeId, revision: created.data.revision,
                confirm: true, fields: { password: { op: "set", value: "synthetic-rotated" } } }
            expect((await handlers.patchProfile(update)).ok).toBe(true)
            expect(writes().at(-1)).toMatchObject({
                options: { expectedSid: sid }, request: { authenticationId: luid, expectedStamp: priorStamp },
            })
            expect((await handlers.patchProfile(update)).body.error.code).toBe("stale_revision")
            const current = (await handlers.listProfiles()).data.profiles[0]
            expect(JSON.stringify(current)).not.toContain("synthetic-rotated")
            const finalStamp = stamp(JSON.stringify(pairs.get("AutoCode/v2/db/API")))
            expect((await handlers.patchProfile({
                kind: "db", id: "api", provider: "windows", scopeId, revision: current.revision, confirm: true,
                fields: { username: { op: "clear" }, password: { op: "clear" } },
            })).ok).toBe(true)
            expect(calls.filter(item => item.request.operation === "profile-pair-delete").at(-1)).toMatchObject({
                options: { expectedSid: sid }, request: { authenticationId: luid, expectedStamp: finalStamp },
            })
            expect(pairs.has("AutoCode/v2/db/API")).toBe(false)
            expect(JSON.parse(configContents).autocode.credentials.windows.db.API).toEqual({ connection: "postgres://localhost/example" })
            const beforeFailures = writes().length
            for (const mode of ["failure", "unverified"]) {
                scanMode = mode
                const failedCatalog = await handlers.listProfiles()
                expect(failedCatalog.data.providers.find(item => item.provider === "windows").unavailable).toBe(true)
                const result = await handlers.createProfile({ ...input, id: "other" })
                expect(result.body.error.code).toBe("provider_unavailable")
            }
            scanMode = "valid"
            observedLuid = "0000000000000002"
            expect((await handlers.createProfile({ ...input, id: "other" })).body.error.code).toBe("provider_unavailable")
            observedLuid = luid
            observedSid = "S-1-5-21-456"
            expect((await handlers.createProfile({ ...input, id: "other" })).body.error.code).toBe("provider_unavailable")
            observedSid = sid
            expect(writes()).toHaveLength(beforeFailures)
            failWrite = true
            expect((await handlers.createProfile({ ...input, id: "other" })).body.error.code).toBe("unknown_write")
            failWrite = false
            expect((await handlers.createProfile({
                ...input, id: "other", provider: "text", confirmPlaintext: true,
            })).body.error.code).toBe("provider_not_allowed")
            expect((await handlers.createProfile({
                ...input, id: "other", provider: "text",
            })).body.error.code).toBe("plaintext_confirmation_required")
            expect(calls.filter(item => ["profile-enumerate", "profile-raw-read", "profile-config-read", "profile-config-write",
                "profile-pair-enumerate", "profile-pair-read", "profile-pair-write", "profile-pair-delete"].includes(item.request.operation))
                .every(item => item.options.expectedSid === sid && item.request.authenticationId === luid)).toBe(true)
            expect(calls.some(item => item.request.operation === "file-write" || item.request.operation === "write")).toBe(false)
            expect(stored.has("AutoCode/v1/db/OTHER")).toBe(false)
            expect(warnings.every(message => message.startsWith("autocode: credential inventory "))).toBe(true)
            expect(JSON.stringify(warnings)).not.toContain("synthetic-password")
        `
        const directory = await mkdtemp(join(tmpdir(), "autocode-handler-mock-"))
        const configRoot = await mkdtemp(join(tmpdir(), "autocode-handler-config-"))
        try {
            const script = join(directory, "handler-mock.mjs")
            await writeFile(script, source)
            const env = {
                HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
                TEMP: directory, TMP: directory, TMPDIR: directory,
                OPENCODE_CONFIG_DIR: process.platform === "win32" ? configRoot : "C:\\SyntheticProfiles\\config",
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
            await rm(configRoot, { recursive: true, force: true })
        }
    }, 60_000)

    test("covers SID policy, Unicode profiles, validation, and redaction without native access", async (): Promise<void> => {
        const source = `
            import { expect, mock } from "bun:test"
            import { Buffer } from "node:buffer"
            import { createHash } from "node:crypto"
            const warnings = []
            console.warn = message => warnings.push(String(message))
            for (const key of ["AUTOCODE_DOTENV_SYNTHETIC", "BUN_OPTIONS", "NODE_OPTIONS", "NODE_PATH"]) {
                expect(process.env[key]).toBeUndefined()
            }
            const childProcess = await import("node:child_process")
            mock.module("node:child_process", () => ({
                ...childProcess,
                spawn() { throw new Error("Native process launch forbidden") },
            }))
            const { CredentialError, WINDOWS_CREDENTIAL_MAX_BYTES } = await import(${JSON.stringify(TYPES_PATH)})
            const { WindowsCredentialProcessError } = await import(${JSON.stringify(PROCESS_PATH)})
            const secret = ${JSON.stringify(SECRET)}
            const sid = "S-1-5-21-123"
            const identity = { sid, account: "synthetic-account" }
            const stored = new Map()
            const requests = []
            let nextResponse
            let inventoryMode = "valid"
            let failWrite = false
            let observedSid = sid
            let observedAuthenticationId = "0000000000000001"
            let omitProfileStamp = false
            let identityCalls = 0
            let driftOnIdentity = 0
            let strictRestCalls = 0
            let failOnStrictRest = 0
            let inventoryKind = "rest"
            let profileReads = 0
            let driftOnProfileRead = 0
            let driftBeforeProfileWrite = false
            mock.module(${JSON.stringify(PROCESS_PATH)}, () => ({
                WindowsCredentialProcessError,
                async runWindowsCredentialOperation(request, options = {}) {
                    requests.push({ request, options })
                    if (nextResponse !== undefined) {
                        const response = nextResponse
                        nextResponse = undefined
                        return response
                    }
                    if (options.expectedSid !== undefined && options.expectedSid !== sid) {
                        throw new WindowsCredentialProcessError("denied")
                    }
                    if (request.operation === "identity") {
                        if (++identityCalls === driftOnIdentity) observedSid = "S-1-5-21-456"
                        return { version: 1, status: "ok", identity: { ...identity, sid: observedSid } }
                    }
                    if (request.operation === "profile-identity") {
                        if (++identityCalls === driftOnIdentity) observedSid = "S-1-5-21-456"
                        return { version: 1, status: "ok", profileSid: observedSid, authenticationId: observedAuthenticationId }
                    }
                    if ((request.operation === "profile-read" || request.operation === "profile-enumerate")
                        && (options.expectedSid !== observedSid || request.authenticationId !== observedAuthenticationId)) {
                        throw new WindowsCredentialProcessError("denied")
                    }
                    if (request.operation === "enumerate" || request.operation === "enumerate-strict" || request.operation === "profile-enumerate") {
                        if (request.operation !== "enumerate" && request.kind === "rest"
                            && ++strictRestCalls === failOnStrictRest) throw new WindowsCredentialProcessError("invalid")
                        if (request.operation !== "enumerate" && request.kind === inventoryKind) {
                            if (inventoryMode === "invalid" || inventoryMode === "too_large") throw new WindowsCredentialProcessError(inventoryMode)
                            if (inventoryMode === "unavailable") return { version: 1, status: "unavailable", nativeCode: 1312 }
                            if (inventoryMode === "noncanonical") return { version: 1, status: "ok", ids: ["lowercase"] }
                            if (inventoryMode === "duplicate") return { version: 1, status: "ok", ids: ["API", "API"] }
                            if (inventoryMode === "overflow") return { version: 1, status: "ok", ids: Array.from({ length: 129 }, (_, i) => "ID_" + i) }
                            if (inventoryMode === "malformed") return { version: 1, status: "ok", ids: null }
                        }
                        const prefix = "AutoCode/v1/" + request.kind + "/"
                        return { version: 1, status: "ok", ids: [...stored.keys()]
                            .filter(target => target.startsWith(prefix)).map(target => target.slice(prefix.length)) }
                    }
                    if (request.operation === "write") {
                        if (failWrite) throw new WindowsCredentialProcessError("denied")
                        stored.set(request.target, request.payload)
                        return { version: 1, status: "ok" }
                    }
                    if (request.operation === "read") {
                        return stored.has(request.target)
                            ? { version: 1, status: "ok", payload: stored.get(request.target) }
                            : { version: 1, status: "missing", nativeCode: 1168 }
                    }
                    if (request.operation === "profile-read") {
                        if (++profileReads === driftOnProfileRead && stored.has(request.target)) {
                            stored.set(request.target, " " + stored.get(request.target))
                        }
                        return stored.has(request.target)
                            ? { version: 1, status: "ok", payload: stored.get(request.target),
                                stamp: omitProfileStamp ? undefined : createHash("sha256").update(stored.get(request.target), "utf8").digest("hex").toUpperCase() }
                            : { version: 1, status: "missing", nativeCode: 1168 }
                    }
                    if (request.operation === "profile-write") {
                        if (failWrite) throw new WindowsCredentialProcessError("denied")
                        if (options.expectedSid !== observedSid || request.authenticationId !== observedAuthenticationId) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        if (driftBeforeProfileWrite) {
                            stored.set(request.target, stored.has(request.target) ? " " + stored.get(request.target)
                                : JSON.stringify({ version: 1, kind: "rest", fields: { authorization: "concurrent" } }))
                        }
                        const expected = stored.has(request.target)
                            ? createHash("sha256").update(stored.get(request.target), "utf8").digest("hex").toUpperCase()
                            : "missing"
                        if (request.expectedStamp !== expected) throw new WindowsCredentialProcessError("denied")
                        stored.set(request.target, request.payload)
                        return { version: 1, status: "ok" }
                    }
                    if (request.operation === "profile-delete") {
                        if (options.expectedSid !== observedSid || request.authenticationId !== observedAuthenticationId) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        const current = stored.get(request.target)
                        if (current === undefined || request.expectedStamp !== createHash("sha256").update(current, "utf8").digest("hex").toUpperCase()) {
                            throw new WindowsCredentialProcessError("denied")
                        }
                        stored.delete(request.target)
                        return { version: 1, status: "ok" }
                    }
                    if (request.operation === "delete") {
                        return stored.delete(request.target)
                            ? { version: 1, status: "ok" }
                            : { version: 1, status: "missing", nativeCode: 1168 }
                    }
                    throw new Error("Unexpected operation")
                },
            }))
            const { createWindowsCredentialProvider, createWindowsProfileProvider, deleteGuardedWindowsProfile, deleteWindowsProfile,
                getWindowsCredentialIdentity, getWindowsProfileStamp, writeGuardedWindowsProfile, writeWindowsProfile } =
                await import(${JSON.stringify(WINDOWS_PATH)})
            const profiles = {
                ssh: { host: "  hôte-例.example.test  ", username: "  opérateur_用户🧪  ", password: secret + ":é漢🧪\\\\\\r\\n\\t\\0" },
                db: { connection: "  jdbc:postgresql://db.example.test/試験  ", username: "  usér_用户🧪  ", password: secret + ":données漢🧪" },
                rest: { authorization: " Bearer " + secret + ":é漢🧪 ", username: "  usér_用户🧪  ", password: secret + ":réponse🔑\\0" },
            }
            const incomplete = {
                ssh: [{}, { password: secret }, { host: "" }, { host: " \\t\\r\\n", password: secret }],
                db: [{}, { password: secret }, { connection: "" }, { connection: " \\t\\r\\n", username: secret }],
                rest: [{}, { username: secret }, { password: secret }],
            }
            async function rejected(action, code, redactions) {
                let caught
                try { await action() } catch (error) { caught = error }
                expect(caught).toBeInstanceOf(CredentialError)
                expect(caught.code).toBe(code)
                expect(caught.message).toBe(new CredentialError(code).message)
                expect(Object.hasOwn(caught, "cause")).toBe(false)
                for (const surface of [caught.message, caught.stack ?? "", JSON.stringify(caught)]) {
                    for (const value of [secret, ...redactions]) expect(surface.includes(value)).toBe(false)
                }
            }
            expect(await getWindowsCredentialIdentity({ expectedSid: sid })).toEqual(identity)
            const guardPin = { sid, authenticationId: observedAuthenticationId }
            const guardTarget = "AutoCode/v1/rest/GUARDED"
            await writeGuardedWindowsProfile("rest", "GUARDED", { authorization: "synthetic" }, guardPin, "missing")
            expect(requests.at(-1).request.operation).toBe("profile-write")
            await rejected(() => writeGuardedWindowsProfile("rest", "GUARDED", { authorization: "replacement" }, guardPin, "missing"), "denied", [])
            const guardStamp = createHash("sha256").update(stored.get(guardTarget), "utf8").digest("hex").toUpperCase()
            await writeGuardedWindowsProfile("rest", "GUARDED", { authorization: "replacement" }, guardPin, guardStamp)
            await rejected(() => writeGuardedWindowsProfile("rest", "GUARDED", { authorization: "other" }, guardPin, guardStamp), "denied", [])
            await rejected(() => deleteGuardedWindowsProfile("rest", "GUARDED", guardPin, guardStamp), "denied", [])
            const finalStamp = createHash("sha256").update(stored.get(guardTarget), "utf8").digest("hex").toUpperCase()
            await deleteGuardedWindowsProfile("rest", "GUARDED", guardPin, finalStamp)
            expect(stored.has(guardTarget)).toBe(false)
            for (const kind of ["ssh", "db", "rest"]) {
                const id = kind === "ssh" ? "test-id" : "TEST_ID"
                const target = "AutoCode/v1/" + kind + "/TEST_ID"
                const options = { expectedSid: sid }
                const provider = createWindowsCredentialProvider(options)
                const missing = await provider.read(kind, id)
                expect(missing).toEqual({ status: "missing" })
                expect(Reflect.get(missing, "nativeCode")).toBe(1168)
                expect(Object.getOwnPropertyDescriptor(missing, "nativeCode").enumerable).toBe(false)
                await writeWindowsProfile(kind, id, profiles[kind], options)
                expect(stored.get(target)).toBe(JSON.stringify({ version: 1, kind, fields: profiles[kind] }))
                expect(await provider.read(kind, id)).toEqual({ status: "found", profile: profiles[kind] })
                const before = stored.get(target)
                const wrong = { expectedSid: "S-1-5-18" }
                for (const action of [
                    () => getWindowsCredentialIdentity(wrong),
                    () => createWindowsCredentialProvider(wrong).read(kind, id),
                    () => writeWindowsProfile(kind, id, profiles[kind], wrong),
                    () => deleteWindowsProfile(kind, id, wrong),
                ]) {
                    await rejected(action, "denied", [id, target, wrong.expectedSid])
                    expect(stored.get(target)).toBe(before)
                }
                for (const invalid of [id + "/" + secret, id + "." + secret, id + " " + secret, id + "\\0" + secret]) {
                    const count = requests.length
                    for (const action of [
                        () => provider.read(kind, invalid),
                        () => writeWindowsProfile(kind, invalid, profiles[kind], options),
                        () => deleteWindowsProfile(kind, invalid, options),
                    ]) await rejected(action, "invalid", [invalid, target])
                    expect(requests.length).toBe(count)
                }
                for (const partial of incomplete[kind]) {
                    const count = requests.length
                    await rejected(() => writeWindowsProfile(kind, id, partial, options), "incomplete", [id, target])
                    expect(requests.length).toBe(count)
                    stored.set(target, JSON.stringify({ version: 1, kind, fields: partial }))
                    expect(await provider.read(kind, id)).toEqual({ status: "incomplete" })
                }
                expect(await deleteWindowsProfile(kind, id, options)).toBe(true)
                expect(await deleteWindowsProfile(kind, id, options)).toBe(false)
            }
            const target = "AutoCode/v1/rest/TEST_ID"
            const provider = createWindowsCredentialProvider()
            for (const malformed of [
                undefined, null, {}, { sid }, { account: secret },
                { sid: 42, account: secret }, { sid: secret, account: 42 },
            ]) {
                nextResponse = { version: 1, status: "ok", identity: malformed }
                await rejected(() => getWindowsCredentialIdentity(), "failed", [sid])
            }
            for (const payload of [undefined, null, 42, { authorization: secret }]) {
                nextResponse = { version: 1, status: "ok", payload }
                await rejected(() => provider.read("rest", "TEST_ID"), "failed", [target])
            }
            const oversized = JSON.stringify({ version: 1, kind: "rest", fields: { authorization: secret + "é".repeat(1280) } })
            nextResponse = { version: 1, status: "ok", payload: oversized }
            await rejected(() => provider.read("rest", "TEST_ID"), "too_large", [target, oversized])
            for (const status of [undefined, null, 42, "unexpected"]) {
                for (const action of [
                    () => getWindowsCredentialIdentity(),
                    () => provider.read("rest", "TEST_ID"),
                    () => provider.enumerate("rest"),
                    () => writeWindowsProfile("rest", "TEST_ID", profiles.rest),
                    () => deleteWindowsProfile("rest", "TEST_ID"),
                ]) {
                    nextResponse = { version: 1, status, payload: secret }
                    await rejected(action, "failed", [target])
                }
            }
            for (const ids of [undefined, null, secret, { id: secret }]) {
                nextResponse = { version: 1, status: "ok", ids }
                await rejected(() => provider.enumerate("rest"), "failed", [])
            }
            const longId = "PRIVATE_ID_" + "A".repeat(32768 - "AutoCode/v1/rest/".length - "PRIVATE_ID_".length)
            const longTarget = "AutoCode/v1/rest/" + longId
            expect(longTarget.length).toBe(32768)
            const requestCount = requests.length
            for (const action of [
                () => provider.read("rest", longId),
                () => writeWindowsProfile("rest", longId, profiles.rest),
                () => deleteWindowsProfile("rest", longId),
            ]) await rejected(action, "invalid", [longId, longTarget])
            expect(requests.length).toBe(requestCount)
            for (const payload of [
                '{"version":1,"kind":"rest","fields":',
                JSON.stringify({ version: 2, kind: "rest", fields: profiles.rest }),
                JSON.stringify({ version: 1, kind: "ssh", fields: profiles.ssh }),
                JSON.stringify({ version: 1, kind: "rest", fields: profiles.rest, extra: secret }),
                JSON.stringify({ version: 1, kind: "rest", fields: { authorization: 42, password: secret } }),
                JSON.stringify({ version: 1, kind: "rest", fields: { ...profiles.rest, extra: secret } }),
            ]) {
                stored.set(target, payload)
                await rejected(() => provider.read("rest", "TEST_ID"), "invalid", [payload, target])
            }
            const basic = { username: "  usér_用户🧪  ", password: secret + ":basic-é漢🧪\\0" }
            await writeWindowsProfile("rest", "TEST_ID", basic)
            expect(await provider.read("rest", "TEST_ID")).toEqual({ status: "found", profile: basic })
            expect(WINDOWS_CREDENTIAL_MAX_BYTES).toBe(2560)
            const fields = { authorization: secret + "é漢🧪" }
            const envelope = () => JSON.stringify({ version: 1, kind: "rest", fields })
            fields.authorization += "x".repeat(WINDOWS_CREDENTIAL_MAX_BYTES - Buffer.byteLength(envelope(), "utf8"))
            await writeWindowsProfile("rest", "TEST_ID", fields)
            expect(Buffer.byteLength(stored.get(target), "utf8")).toBe(WINDOWS_CREDENTIAL_MAX_BYTES)
            expect(await provider.read("rest", "TEST_ID")).toEqual({ status: "found", profile: fields })
            const before = stored.get(target)
            for (const padding of [1, 255]) {
                fields.authorization += "x".repeat(padding)
                const count = requests.length
                await rejected(() => writeWindowsProfile("rest", "TEST_ID", fields), "too_large", [target, fields.authorization])
                expect(requests.length).toBe(count)
                expect(stored.get(target)).toBe(before)
            }
            stored.clear()
            const strictProvider = createWindowsCredentialProvider({ expectedSid: sid }, true)
            const stamps = new WeakMap()
            const stampFor = target => stored.has(target)
                ? createHash("sha256").update(stored.get(target), "utf8").digest("hex").toUpperCase() : "missing"
            const stampedStrictProvider = {
                enumerate: kind => strictProvider.enumerate(kind),
                async read(kind, id) {
                    const result = await strictProvider.read(kind, id)
                    if (result.status === "found") stamps.set(result, stampFor("AutoCode/v1/" + kind + "/" + id))
                    return result
                },
            }
            expect(await strictProvider.enumerate("db")).toEqual([])
            expect(requests.at(-1)).toEqual({
                request: { operation: "enumerate-strict", kind: "db" },
                options: { expectedSid: sid },
            })
            await createWindowsCredentialProvider().enumerate("db")
            expect(requests.at(-1).request.operation).toBe("enumerate")
            const plaintextStored = new Map()
            let failPlainInventory = false
            const plaintextProvider = () => ({
                async enumerate(kind) {
                    if (failPlainInventory) throw new Error("synthetic inventory failure")
                    const prefix = kind + "/"
                    return [...plaintextStored.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
                },
                async read(kind, id) {
                    const profile = plaintextStored.get(kind + "/" + id)
                    return profile === undefined ? { status: "missing" } : { status: "found", profile }
                },
            })
            const plaintext = await import(${JSON.stringify(PLAINTEXT_PATH)})
            mock.module(${JSON.stringify(PLAINTEXT_PATH)}, () => ({
                ...plaintext,
                createPlaintextCredentialProvider: plaintextProvider,
            }))
            const provision = await import(${JSON.stringify(PROVISION_PATH)})
            mock.module(${JSON.stringify(PROVISION_PATH)}, () => ({
                ...provision,
                async createPinnedWindowsPlaintextProvider() { return plaintextProvider() },
                async writePinnedWindowsPlaintextProfile() { throw new Error("synthetic writer failure") },
            }))
            const { createCredentialProfileService } = await import(${JSON.stringify(SERVICE_PATH)})
            const plaintextWrites = []
            let failPlainWrite = false
            let policy = "auto"
            let policyCalls = 0
            let changePolicyOnCall = 0
            const serviceOptions = {
                platform: "win32", expectedSid: sid,
                loadPolicy: async () => {
                    if (++policyCalls === changePolicyOnCall) policy = "windows"
                    return policy
                },
                writePlaintextAtomic: async (kind, id, fields, expected, expectedSid, pin) => {
                    if (pin?.sid !== observedSid || pin?.authenticationId !== observedAuthenticationId) throw new Error("pin mismatch")
                    if (failPlainWrite) throw new Error("synthetic plaintext failure")
                    plaintextWrites.push({ kind, id, expected, expectedSid })
                    plaintextStored.set(kind + "/" + id, { ...fields })
                },
            }
            const input = { kind: "rest", id: "api", provider: "windows", fields: { authorization: "Bearer " + secret } }
            const nativeWrites = () => requests.filter(item => item.request.operation === "write" || item.request.operation === "profile-write").length
            const defaultService = createCredentialProfileService({
                ...serviceOptions,
                createProvider: async (name, _sid, pin) => name === "windows" ? createWindowsProfileProvider(pin) : plaintextProvider(),
                windowsInventoryComplete: true,
                writeWindows: writeGuardedWindowsProfile,
            })
            const defaultListing = await defaultService.listCredentialProfiles()
            expect(defaultListing.ok).toBe(true)
            expect(defaultListing.data.profiles).toEqual([])
            expect(defaultListing.data.providers.find(item => item.provider === "windows").unavailable).toBe(false)
            const defaultCreated = await defaultService.createCredentialProfile(input)
            expect(defaultCreated.ok).toBe(true)
            expect((await defaultService.listCredentialProfiles()).data.profiles).toMatchObject([
                { kind: "rest", id: "API", provider: "windows", unavailable: false, readOnly: false },
            ])
            expect(requests.filter(item => item.request.operation === "profile-write").at(-1)).toMatchObject({
                request: { authenticationId: observedAuthenticationId, expectedStamp: "missing" }, options: { expectedSid: sid },
            })
            const defaultUpdate = { kind: "rest", id: "api", provider: "windows", revision: defaultCreated.data.revision,
                confirm: true, fields: { authorization: { op: "set", value: "rotated" } } }
            const originalStamp = createHash("sha256").update(stored.get("AutoCode/v1/rest/API"), "utf8").digest("hex").toUpperCase()
            expect((await defaultService.updateCredentialProfile(defaultUpdate)).ok).toBe(true)
            expect(requests.filter(item => item.request.operation === "profile-write").at(-1).request.expectedStamp).toBe(originalStamp)
            expect((await defaultService.updateCredentialProfile(defaultUpdate)).error.code).toBe("stale_revision")
            const currentDefault = (await defaultService.listCredentialProfiles()).data.profiles[0]
            const driftUpdate = { ...defaultUpdate, revision: currentDefault.revision,
                fields: { authorization: { op: "set", value: "replacement" } } }
            const writesBeforeDrift = nativeWrites()
            driftOnProfileRead = profileReads + 2
            expect((await defaultService.updateCredentialProfile(driftUpdate)).error.code).toBe("stale_revision")
            driftOnProfileRead = 0
            expect(nativeWrites()).toBe(writesBeforeDrift)
            omitProfileStamp = true
            expect((await defaultService.updateCredentialProfile(driftUpdate)).error.code).toBe("provider_unavailable")
            omitProfileStamp = false
            const currentAfterDrift = (await defaultService.listCredentialProfiles()).data.profiles[0]
            driftBeforeProfileWrite = true
            expect((await defaultService.updateCredentialProfile({ ...driftUpdate, revision: currentAfterDrift.revision })).error.code).toBe("write_failed")
            expect(JSON.parse(stored.get("AutoCode/v1/rest/API")).fields.authorization).toBe("rotated")
            expect((await defaultService.createCredentialProfile({ ...input, id: "concurrent" })).error.code).toBe("write_failed")
            expect(JSON.parse(stored.get("AutoCode/v1/rest/CONCURRENT")).fields.authorization).toBe("concurrent")
            driftBeforeProfileWrite = false
            stored.clear()
            expect(plaintextWrites).toHaveLength(0)
            const autoNoPlainWriter = createCredentialProfileService({
                platform: "win32", expectedSid: sid, loadPolicy: async () => "auto",
                createProvider: async (name, _sid, pin) => name === "windows" ? createWindowsProfileProvider(pin) : plaintextProvider(),
                windowsInventoryComplete: true,
            })
            expect((await autoNoPlainWriter.listCredentialProfiles()).data.providers.find(item => item.provider === "text").readOnly).toBe(true)
            expect((await autoNoPlainWriter.createCredentialProfile({ ...input, id: "no_plain_writer" })).error.code).toBe("provider_unavailable")
            expect((await autoNoPlainWriter.createCredentialProfile({
                ...input, id: "plain_blocked", provider: "text", confirmPlaintext: true,
            })).error.code).toBe("provider_unavailable")
            const writesBeforePlainInventoryFailure = nativeWrites()
            failPlainInventory = true
            expect((await autoNoPlainWriter.createCredentialProfile({ ...input, id: "plain_inventory_failure" })).error.code).toBe("provider_unavailable")
            expect(nativeWrites()).toBe(writesBeforePlainInventoryFailure)
            failPlainInventory = false
            stored.clear()
            const noPlainWriterService = createCredentialProfileService({
                platform: "win32", expectedSid: sid, loadPolicy: async () => "text",
                createProvider: async () => plaintextProvider(),
            })
            const noPlainWriterListing = await noPlainWriterService.listCredentialProfiles()
            expect(noPlainWriterListing.data.providers.find(item => item.provider === "text").readOnly).toBe(true)
            expect((await noPlainWriterService.createCredentialProfile({
                ...input, provider: "text", confirmPlaintext: true,
            })).error.code).toBe("provider_unavailable")
            expect(plaintextWrites).toHaveLength(0)
            const pinTarget = "AutoCode/v1/rest/PINNED"
            stored.set(pinTarget, JSON.stringify({ version: 1, kind: "rest", fields: { authorization: "synthetic" } }))
            const suppliedPin = { sid, authenticationId: observedAuthenticationId }
            const pinnedProvider = createWindowsProfileProvider(suppliedPin)
            suppliedPin.sid = "S-1-5-21-456"
            suppliedPin.authenticationId = "0000000000000002"
            await pinnedProvider.enumerate("rest")
            expect(requests.at(-1).options.expectedSid).toBe(sid)
            expect(requests.at(-1).request.authenticationId).toBe(observedAuthenticationId)
            const stamped = await pinnedProvider.read("rest", "PINNED")
            expect(requests.at(-1).options.expectedSid).toBe(sid)
            expect(requests.at(-1).request.authenticationId).toBe(observedAuthenticationId)
            expect(getWindowsProfileStamp(stamped)).toBe(stampFor(pinTarget))
            expect(JSON.stringify(stamped)).not.toContain(stampFor(pinTarget))
            omitProfileStamp = true
            await rejected(() => pinnedProvider.read("rest", "PINNED"), "failed", [])
            omitProfileStamp = false
            nextResponse = { version: 1, status: "missing" }
            await rejected(() => pinnedProvider.read("rest", "PINNED"), "failed", [])
            expect((await defaultService.listCredentialProfiles()).ok).toBe(true)
            for (const item of requests.filter(item => item.request.operation === "profile-read"
                || item.request.operation === "profile-enumerate")) {
                expect(item.options.expectedSid).toBe(sid)
                expect(item.request.authenticationId).toBe(observedAuthenticationId)
            }
            expect(requests.some(item => item.request.operation === "profile-read" && item.request.target === pinTarget)).toBe(true)
            stored.delete(pinTarget)
            const afterAutoNoPlainWriter = nativeWrites()
            nextResponse = { version: 1, status: "ok", profileSid: sid }
            expect((await defaultService.createCredentialProfile(input)).error.code).toBe("provider_unavailable")
            observedAuthenticationId = "0000000000000002"
            expect((await defaultService.createCredentialProfile(input)).error.code).toBe("provider_unavailable")
            expect(nativeWrites()).toBe(afterAutoNoPlainWriter)
            observedAuthenticationId = "0000000000000001"
            const noWriterService = createCredentialProfileService({
                ...serviceOptions,
                createProvider: async name => name === "windows" ? stampedStrictProvider : plaintextProvider(),
                getWindowsStamp: result => stamps.get(result),
                windowsInventoryComplete: true,
            })
            expect((await noWriterService.createCredentialProfile(input)).error.code).toBe("provider_unavailable")
            expect(nativeWrites()).toBe(afterAutoNoPlainWriter)
            const service = createCredentialProfileService({
                ...serviceOptions,
                createProvider: async name => name === "windows" ? stampedStrictProvider : plaintextProvider(),
                getWindowsStamp: result => stamps.get(result),
                windowsInventoryComplete: true,
                writeWindows: async (kind, id, fields, pin, expectedStamp) => {
                    if (pin.sid !== observedSid || pin.authenticationId !== observedAuthenticationId) throw new Error("pin mismatch")
                    if (expectedStamp !== stampFor("AutoCode/v1/" + kind + "/" + id)) throw new Error("stamp mismatch")
                    await writeGuardedWindowsProfile(kind, id, fields, pin, expectedStamp)
                },
            })
            const listing = await service.listCredentialProfiles()
            expect(listing.ok).toBe(true)
            expect(listing.data.profiles).toEqual([])
            expect(listing.data.providers.find(item => item.provider === "windows").unavailable).toBe(false)
            const created = await service.createCredentialProfile(input)
            expect(created.ok).toBe(true)
            expect(created.data.id).toBe("API")
            expect(requests.filter(item => item.request.operation === "profile-write").at(-1).options.expectedSid).toBe(sid)
            const validListing = await service.listCredentialProfiles()
            expect(validListing.data.profiles).toMatchObject([{ kind: "rest", id: "API", provider: "windows", unavailable: false }])
            const noWriterListing = await noWriterService.listCredentialProfiles()
            expect(noWriterListing.data.profiles[0].readOnly).toBe(true)
            expect(noWriterListing.data.profiles[0].revision).toBeUndefined()
            const beforeNoWriterUpdate = nativeWrites()
            expect((await noWriterService.updateCredentialProfile({
                kind: "rest", id: "api", provider: "windows", revision: validListing.data.profiles[0].revision, confirm: true,
                fields: { authorization: { op: "set", value: "other" } },
            })).error.code).toBe("provider_unavailable")
            expect(nativeWrites()).toBe(beforeNoWriterUpdate)
            const sshTarget = "AutoCode/v1/ssh/DEV_WEST"
            stored.set(sshTarget, JSON.stringify({ version: 1, kind: "ssh", fields: { host: "synthetic-host", agent: "synthetic-agent" } }))
            const sshInput = { kind: "ssh", id: "dev-west", fields: { host: "synthetic-host", agent: "synthetic-agent" }, confirmPlaintext: true }
            const beforeCollisionWrites = nativeWrites()
            const beforeCollisionPlaintext = plaintextWrites.length
            for (const provider of ["windows", "text"]) {
                const expected = provider === "windows" ? "duplicate_profile" : "provider_unavailable"
                expect((await defaultService.createCredentialProfile({ ...sshInput, provider })).error.code).toBe(expected)
                expect((await service.createCredentialProfile({ ...sshInput, provider })).error.code).toBe(expected)
            }
            expect(requests.some(item => item.request.operation === "read" && item.request.target === sshTarget)).toBe(true)
            expect(nativeWrites()).toBe(beforeCollisionWrites)
            expect(plaintextWrites.length).toBe(beforeCollisionPlaintext)
            stored.delete(sshTarget)
            expect((await service.createCredentialProfile({ ...input, provider: "text", confirmPlaintext: true })).error.code).toBe("provider_unavailable")
            const updated = await service.updateCredentialProfile({
                kind: "rest", id: "api", provider: "windows", revision: created.data.revision,
                fields: { authorization: { op: "set", value: "new" } },
            })
            expect(updated.ok).toBe(true)
            policy = "text"
            const plainInput = { ...input, id: "plain", provider: "text" }
            expect((await service.createCredentialProfile(plainInput)).error.code).toBe("plaintext_confirmation_required")
            const plainCreated = await service.createCredentialProfile({ ...plainInput, confirmPlaintext: true })
            expect(plainCreated.ok).toBe(true)
            expect(plaintextWrites).toMatchObject([{ kind: "rest", id: "PLAIN", expected: { status: "missing" }, expectedSid: sid }])
            const plainUpdate = {
                kind: "rest", id: "plain", provider: "text", revision: plainCreated.data.revision, confirm: true,
                fields: { authorization: { op: "set", value: "new plain" } },
            }
            expect((await service.updateCredentialProfile(plainUpdate)).error.code).toBe("plaintext_confirmation_required")
            expect((await service.updateCredentialProfile({ ...plainUpdate, confirmPlaintext: true })).ok).toBe(true)
            expect(plaintextWrites[1]).toMatchObject({ kind: "rest", id: "PLAIN", expected: { status: "found" }, expectedSid: sid })
            policy = "auto"
            for (const mode of ["invalid", "too_large", "unavailable", "noncanonical", "duplicate", "overflow", "malformed"]) {
                inventoryMode = mode
                const writesBefore = nativeWrites()
                const plainBefore = plaintextWrites.length
                const failedListing = await service.listCredentialProfiles()
                expect(failedListing.ok).toBe(true)
                const windows = failedListing.data.providers.find(item => item.provider === "windows")
                expect(windows.unavailable).toBe(true)
                if (mode === "too_large" || mode === "overflow") expect(windows.truncated).toBe(true)
                for (const provider of ["windows", "text"]) {
                    expect((await service.createCredentialProfile({
                        ...input, id: "other", provider, confirmPlaintext: true,
                    })).error.code).toBe("provider_unavailable")
                }
                expect(nativeWrites()).toBe(writesBefore)
                expect(plaintextWrites.length).toBe(plainBefore)
            }
            inventoryMode = "valid"
            for (const kind of ["db", "rest", "ssh"]) {
                inventoryKind = kind
                for (const mode of ["invalid", "too_large", "unavailable", "noncanonical", "duplicate", "overflow", "malformed"]) {
                    inventoryMode = mode
                    const writesBefore = nativeWrites()
                    const plainBefore = plaintextWrites.length
                    const unavailable = await defaultService.listCredentialProfiles()
                    expect(unavailable.data.providers.find(item => item.provider === "windows").unavailable).toBe(true)
                    if (mode === "too_large" || mode === "overflow") expect(unavailable.data.truncated).toBe(true)
                    for (const provider of ["windows", "text"]) {
                        expect((await defaultService.createCredentialProfile({
                            ...input, id: "other", provider, confirmPlaintext: true,
                        })).error.code).toBe("provider_unavailable")
                    }
                    expect(nativeWrites()).toBe(writesBefore)
                    expect(plaintextWrites.length).toBe(plainBefore)
                }
            }
            inventoryKind = "rest"
            inventoryMode = "valid"
            for (const provider of ["windows", "text"]) {
                const writesBefore = nativeWrites()
                const plainBefore = plaintextWrites.length
                failOnStrictRest = strictRestCalls + 2
                expect((await service.createCredentialProfile({
                    ...input, id: "other", provider, confirmPlaintext: true,
                })).error.code).toBe(provider === "windows" ? "stale_revision" : "provider_unavailable")
                failOnStrictRest = 0
                driftOnIdentity = identityCalls + 2
                expect((await service.createCredentialProfile({
                    ...input, id: "other", provider, confirmPlaintext: true,
                })).error.code).toBe("provider_unavailable")
                observedSid = sid
                driftOnIdentity = 0
                expect(nativeWrites()).toBe(writesBefore)
                expect(plaintextWrites.length).toBe(plainBefore)
            }
            changePolicyOnCall = policyCalls + 2
            const beforePolicyChange = nativeWrites()
            expect((await service.createCredentialProfile({ ...input, id: "other" })).error.code).toBe("stale_revision")
            expect(nativeWrites()).toBe(beforePolicyChange)
            policy = "auto"
            changePolicyOnCall = 0
            const plainBeforeFailure = plaintextWrites.length
            failWrite = true
            expect((await service.createCredentialProfile({ ...input, id: "other" })).error.code).toBe("write_failed")
            failWrite = false
            expect(plaintextWrites.length).toBe(plainBeforeFailure)
            const nativeBeforePlainFailure = nativeWrites()
            policy = "text"
            failPlainWrite = true
            expect((await service.createCredentialProfile({
                ...input, id: "other", provider: "text", confirmPlaintext: true,
            })).error.code).toBe("write_failed")
            failPlainWrite = false
            expect(nativeWrites()).toBe(nativeBeforePlainFailure)
            expect(plaintextWrites.length).toBe(plainBeforeFailure)
            const offWindows = createCredentialProfileService({
                platform: "darwin", loadPolicy: async () => "windows",
            })
            const beforeOffWindows = nativeWrites()
            expect((await offWindows.listCredentialProfiles()).data.providers.find(item => item.provider === "windows").unavailable).toBe(true)
            expect((await offWindows.createCredentialProfile(input)).error.code).toBe("provider_unavailable")
            expect(nativeWrites()).toBe(beforeOffWindows)
            expect(plaintextWrites.length).toBe(plainBeforeFailure)
            const strictRequests = requests.filter(item => item.request.operation === "enumerate-strict")
            expect(strictRequests.length).toBeGreaterThan(0)
            expect(strictRequests.every(item => item.options.expectedSid === sid)).toBe(true)
            expect(new Set(strictRequests.map(item => item.request.kind))).toEqual(new Set(["db", "rest", "ssh"]))
            const pinnedRequests = requests.filter(item => item.request.operation === "profile-enumerate")
            expect(pinnedRequests.every(item => item.options.expectedSid === sid && item.request.authenticationId === "0000000000000001")).toBe(true)
            expect(new Set(pinnedRequests.map(item => item.request.kind))).toEqual(new Set(["db", "rest", "ssh"]))
            expect(warnings.every(message => message.startsWith("autocode: credential inventory "))).toBe(true)
            expect(JSON.stringify(warnings)).not.toContain(secret)
        `
        const directory = await mkdtemp(join(tmpdir(), "autocode-windows-mock-"))
        const configRoot = await mkdtemp(join(tmpdir(), "autocode-windows-config-"))
        try {
            await writeFile(join(directory, ".env"), "AUTOCODE_DOTENV_SYNTHETIC=synthetic\n")
            const script = join(directory, "windows-mock.mjs")
            await writeFile(script, source)
            const env = {
                HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
                TEMP: directory, TMP: directory, TMPDIR: directory,
                OPENCODE_CONFIG_DIR: configRoot,
                ...(process.platform === "win32" ? { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" } : {}),
            }
            const child = Bun.spawn([process.execPath, "--no-env-file", script], {
                cwd: directory, env, stdout: "pipe", stderr: "pipe",
            })
            const [exitCode, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ])
            expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: "" })
        } finally {
            await rm(directory, { recursive: true, force: true })
            await rm(configRoot, { recursive: true, force: true })
        }
    }, 60_000)

    test("keeps process error nativeCode metadata nonenumerable and failed message fixed", (): void => {
        const error = new WindowsCredentialProcessError("failed", 1168)
        expect(error).toBeInstanceOf(CredentialError)
        expect(error.code).toBe("failed")
        expect(error.message).toBe("Credential read failed.")
        expect(error.nativeCode).toBe(1168)
        expect(Object.getOwnPropertyDescriptor(error, "nativeCode")?.enumerable).toBe(false)
        expect(Object.keys(error)).not.toContain("nativeCode")
        expect(JSON.stringify(error)).not.toContain("nativeCode")
    })
})

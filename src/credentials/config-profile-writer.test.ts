import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    deleteConfigProfile, readConfigProfileRevision, setConfigProfile,
    type ConfigProfileTarget,
} from "./config-profile-writer"
import * as provision from "./provision"
import * as windows from "./windows"
import { readSecureWindowsFile, writeSecureWindowsFile } from "./windows-files"
import * as windowsProcess from "./windows-process"

const target: ConfigProfileTarget = { provider: "text", kind: "db", id: "DATABASE" }
const secret = "synthetic-credential-canary"

async function withGlobalConfig(run: (root: string, file: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "autocode-config-writer-"))
    const previous = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = root
    try {
        await chmod(root, 0o700)
        await run(root, join(root, "autocode.jsonc"))
    } finally {
        if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = previous
        await rm(root, { recursive: true, force: true })
    }
}

describe("global credential config writer", (): void => {
    test.skipIf(process.platform === "win32")("writes and deletes only the selected worktree text configuration", async (): Promise<void> => {
        await withGlobalConfig(async (root: string, file: string): Promise<void> => {
            const worktree = join(root, "worktree")
            const local = join(worktree, ".opencode")
            await mkdir(local, { recursive: true, mode: 0o700 })
            await writeFile(file, '{"autocode":{"credentials":{"text":{"db":{"DATABASE":{"connection":"global"}}}}}}', { mode: 0o600 })
            const scope = { worktree }
            const initial = await readConfigProfileRevision(undefined, "text", scope)
            expect(initial).toBe("missing")
            const result = await setConfigProfile(target, { connection: "local", password: secret }, initial, undefined, scope)
            expect(result.status).toBe("written")
            if (result.status !== "written") throw new Error("Expected write")
            expect(await readFile(file, "utf8")).not.toContain(secret)
            await expect(setConfigProfile(target, { connection: "stale" }, initial, undefined, scope))
                .rejects.toMatchObject({ reason: "changed" })
            await expect(setConfigProfile({ ...target, provider: "windows" }, { connection: "native" }, result.revision, undefined, scope))
                .rejects.toMatchObject({ code: "invalid" })
            expect((await deleteConfigProfile(target, result.revision, undefined, scope)).status).toBe("written")
            expect(await readFile(file, "utf8")).toContain('"connection":"global"')
            expect(await readFile(join(local, "autocode.jsonc"), "utf8")).not.toContain(secret)
        })
    })

    test.skipIf(process.platform === "win32")("rejects a symlinked worktree config directory", async (): Promise<void> => {
        await withGlobalConfig(async (root: string): Promise<void> => {
            const worktree = join(root, "worktree")
            const destination = join(root, "destination")
            await mkdir(worktree, { mode: 0o700 })
            await mkdir(destination, { mode: 0o700 })
            await symlink(destination, join(worktree, ".opencode"))
            await expect(readConfigProfileRevision(undefined, "text", { worktree })).rejects.toMatchObject({ code: "denied" })
        })
    })

    for (const location of ["git", "workspace"] as const) {
        test.skipIf(process.platform === "win32")(`reads, sets and deletes text profiles in a ${location} root`, async (): Promise<void> => {
            const temp = await mkdtemp(join(tmpdir(), "autocode-config-location-"))
            const root = join(temp, "config")
            const previousCwd = process.cwd()
            const previousConfig = process.env.OPENCODE_CONFIG_DIR
            try {
                await mkdir(root, { mode: 0o700 })
                if (location === "git") await mkdir(join(temp, ".git"))
                else process.chdir(temp)
                process.env.OPENCODE_CONFIG_DIR = root
                const initial = await readConfigProfileRevision()
                expect(initial).toBe("missing")
                const profile = { connection: "fixture-database", password: secret }
                const written = await setConfigProfile(target, profile, initial)
                expect(written.status).toBe("written")
                if (written.status !== "written") throw new Error("Expected write")
                expect(await readConfigProfileRevision()).toBe(written.revision)
                const contents = JSON.parse(await readFile(join(root, "autocode.jsonc"), "utf8"))
                expect(contents.autocode.credentials.text.db.DATABASE).toEqual(profile)
                const deleted = await deleteConfigProfile(target, written.revision)
                expect(deleted.status).toBe("written")
                if (deleted.status !== "written") throw new Error("Expected delete")
                expect(await readConfigProfileRevision()).toBe(deleted.revision)
                const after = await readFile(join(root, "autocode.jsonc"), "utf8")
                expect(after).not.toContain(secret)
                expect(JSON.parse(after).autocode?.credentials?.text?.db?.DATABASE).toBeUndefined()
            } finally {
                process.chdir(previousCwd)
                if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
                else process.env.OPENCODE_CONFIG_DIR = previousConfig
                await rm(temp, { recursive: true, force: true })
            }
        })
    }

    test.skipIf(process.platform === "win32")("sets and deletes profiles while preserving siblings, comments and mode", async (): Promise<void> => {
        await withGlobalConfig(async (_root: string, file: string): Promise<void> => {
            const original = '{\n  // retain this\n  "other": {"value": 1},\n  "autocode": {"credentials": {"provider": "text", "text": {"db": {"OTHER": {"connection": "other"}}}}},\n}\n'
            await writeFile(file, original, { mode: 0o600 })
            const first = await readConfigProfileRevision()
            const written = await setConfigProfile(target, { connection: "db", password: secret }, first)
            expect(written.status).toBe("written")
            const contents = await readFile(file, "utf8")
            expect(contents).toContain("// retain this")
            expect(contents).toContain('"OTHER": {"connection": "other"}')
            expect(contents).toContain('"provider": "text"')
            expect((await stat(file)).mode & 0o7777).toBe(0o600)
            if (written.status !== "written") throw new Error("Expected write")
            const deleted = await deleteConfigProfile(target, written.revision)
            expect(deleted.status).toBe("written")
            const after = await readFile(file, "utf8")
            expect(after).not.toContain(secret)
            expect(after).toContain("// retain this")
            expect(after).toContain('"OTHER": {"connection": "other"}')
        })
    })

    test.skipIf(process.platform === "win32")("guards concurrent writes and preserves external edits", async (): Promise<void> => {
        await withGlobalConfig(async (_root: string, file: string): Promise<void> => {
            const initial = await readConfigProfileRevision()
            expect(initial).toBe("missing")
            const results = await Promise.allSettled([
                setConfigProfile(target, { connection: "first" }, initial),
                setConfigProfile({ ...target, id: "OTHER" }, { connection: "second" }, initial),
            ])
            expect(results.filter((result): boolean => result.status === "fulfilled")).toHaveLength(1)
            expect(results.filter((result): boolean => result.status === "rejected")).toHaveLength(1)
            const old = await readConfigProfileRevision()
            const external = '{ "outside": true }'
            await writeFile(file, external)
            await expect(setConfigProfile(target, { connection: "third" }, old))
                .rejects.toMatchObject({ reason: "changed" })
            expect(await readFile(file, "utf8")).toBe(external)
        })
    })

    test.skipIf(process.platform === "win32")("reports drift when post-commit verification observes another revision", async (): Promise<void> => {
        await withGlobalConfig(async (): Promise<void> => {
            const before = await readConfigProfileRevision()
            const read = provision.readGuardedPosixFile
            let calls = 0
            const spy = spyOn(provision, "readGuardedPosixFile").mockImplementation(async (path: string) => {
                calls++
                return calls === 4 ? { status: "found", contents: "{}" } : read(path)
            })
            try {
                expect(await setConfigProfile(target, { connection: "db" }, before)).toEqual({ status: "drift" })
            } finally {
                spy.mockRestore()
            }
        })
    })

    test.skipIf(process.platform === "win32")("rechecks the revision immediately before commit", async (): Promise<void> => {
        await withGlobalConfig(async (_root: string, file: string): Promise<void> => {
            const before = await readConfigProfileRevision()
            const read = provision.readGuardedPosixFile
            let calls = 0
            const spy = spyOn(provision, "readGuardedPosixFile").mockImplementation(async (path: string) => {
                calls++
                if (calls === 3) {
                    await writeFile(file, '{"external":true}', { mode: 0o600 })
                }
                return read(path)
            })
            try {
                await expect(setConfigProfile(target, { connection: "db" }, before))
                    .rejects.toMatchObject({ reason: "changed" })
                expect(await readFile(file, "utf8")).toBe('{"external":true}')
            } finally {
                spy.mockRestore()
            }
        })
    })

    test.skipIf(process.platform === "win32")("rejects unsafe files, ambiguous JSONC and comment loss", async (): Promise<void> => {
        await withGlobalConfig(async (root: string, file: string): Promise<void> => {
            await writeFile(file, '{"x":1,"x":2}', { mode: 0o600 })
            await expect(readConfigProfileRevision()).rejects.toMatchObject({ code: "invalid" })
            await writeFile(file, '{"autocode":{"credentials":{"text":{"db":{"DATABASE":{/* keep */"connection":"db"}}}}}}')
            const before = await readConfigProfileRevision()
            await expect(deleteConfigProfile(target, before)).rejects.toMatchObject({ reason: "comments" })
            expect(await readFile(file, "utf8")).toContain("/* keep */")
            await chmod(file, 0o644)
            await expect(readConfigProfileRevision()).rejects.toMatchObject({ code: "denied" })
            await chmod(file, 0o600)
            await chmod(root, 0o755)
            await expect(readConfigProfileRevision()).rejects.toMatchObject({ code: "denied" })
        })
    })

    test.skipIf(process.platform === "win32")("validates provider restrictions without exposing secrets", async (): Promise<void> => {
        await withGlobalConfig(async (): Promise<void> => {
            const before = await readConfigProfileRevision()
            const invalid = [
                setConfigProfile(target, {}, before),
                setConfigProfile({ ...target, provider: "windows" }, { username: secret }, before),
                setConfigProfile({ ...target, provider: "linux" }, { connection: secret }, before),
                setConfigProfile({ ...target, id: "bad-id" }, { connection: secret }, before),
            ]
            for (const result of await Promise.allSettled(invalid)) {
                expect(result.status).toBe("rejected")
                if (result.status === "rejected") expect(String(result.reason)).not.toContain(secret)
            }
            expect(await setConfigProfile({ ...target, provider: "windows" }, { connection: "db" }, before))
                .toMatchObject({ status: "written" })
        })
    })

    test.skipIf(process.platform === "win32")("rejects Windows pins on other platforms", async (): Promise<void> => {
        const pin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
        await expect(readConfigProfileRevision(pin)).rejects.toMatchObject({ code: "unsupported" })
        await expect(setConfigProfile(target, { connection: "db" }, "missing", pin)).rejects.toMatchObject({ code: "unsupported" })
        await expect(deleteConfigProfile(target, "missing", pin)).rejects.toMatchObject({ code: "unsupported" })
    })

    test.skipIf(process.platform !== "win32")("uses caller pin throughout reads, writes and identity drift", async (): Promise<void> => {
        await withGlobalConfig(async (): Promise<void> => {
            const pin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
            let current = { ...pin }
            let raw = Buffer.from('{"autocode":{"credentials":{"windows":{"db":{"DATABASE":{"connection":"db"}}}}}}')
            let drift = false
            let driftBeforeWrite = false
            const identity = spyOn(windows, "getWindowsProfilePin").mockRejectedValue(new Error("Unexpected repin"))
            const run = spyOn(windowsProcess, "runWindowsCredentialOperation").mockImplementation(async (request, options) => {
                if (!("authenticationId" in request) || options?.expectedSid !== current.sid
                    || request.authenticationId !== current.authenticationId) {
                    throw new windowsProcess.WindowsCredentialProcessError("denied")
                }
                const stamp = createHash("sha256").update(raw).digest("hex").toUpperCase()
                if (request.operation === "profile-config-read") {
                    return { version: 1, status: "ok", payload: raw.toString("base64"), stamp }
                }
                if (request.operation !== "profile-config-write") throw new Error("Unexpected operation")
                if (driftBeforeWrite) {
                    current = { ...current, sid: "S-1-5-21-999" }
                    throw new windowsProcess.WindowsCredentialProcessError("denied")
                }
                expect(request.expectedStamp).toBe(stamp)
                raw = Buffer.from(request.payload, "base64")
                if (drift) current = { ...current, authenticationId: "0000000000000002" }
                return { version: 1, status: "ok" }
            })
            try {
                const pending = readConfigProfileRevision(pin)
                pin.sid = "S-1-5-21-999"
                const revision = await pending
                pin.sid = current.sid
                await expect(readConfigProfileRevision({ ...pin, authenticationId: "invalid" }))
                    .rejects.toMatchObject({ code: "invalid" })
                for (const wrong of [
                    { ...pin, sid: "S-1-5-21-999" },
                    { ...pin, authenticationId: "0000000000000002" },
                ]) {
                    await expect(readConfigProfileRevision(wrong)).rejects.toMatchObject({ code: "denied" })
                    await expect(setConfigProfile(target, { connection: "db" }, revision, wrong)).rejects.toMatchObject({ code: "denied" })
                    await expect(deleteConfigProfile({ ...target, provider: "windows" }, revision, wrong))
                        .rejects.toMatchObject({ code: "denied" })
                }
                const pendingWrite = setConfigProfile(target, { connection: "db" }, revision, pin)
                pin.authenticationId = "0000000000000002"
                const written = await pendingWrite
                pin.authenticationId = current.authenticationId
                expect(written.status).toBe("written")
                if (written.status !== "written") throw new Error("Expected write")
                const deleted = await deleteConfigProfile({ ...target, provider: "windows" }, written.revision, pin)
                expect(deleted.status).toBe("written")
                if (deleted.status !== "written") throw new Error("Expected delete")
                driftBeforeWrite = true
                expect(await setConfigProfile(target, { connection: "replacement" }, deleted.revision, pin))
                    .toEqual({ status: "drift" })
                current = { ...pin }
                driftBeforeWrite = false
                drift = true
                expect(await setConfigProfile(target, { connection: "replacement" }, deleted.revision, pin))
                    .toEqual({ status: "drift" })
                expect(identity).not.toHaveBeenCalled()
            } finally {
                run.mockRestore()
                identity.mockRestore()
            }
        })
    })

    test.skipIf(process.platform !== "win32")("pins Windows writes and reports stale, uncertain and unverifiable commits", async (): Promise<void> => {
        await withGlobalConfig(async (): Promise<void> => {
            const pin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
            const identity = spyOn(windows, "getWindowsProfilePin").mockResolvedValue(pin)
            let raw: Buffer | undefined = Buffer.from('{"other":true,/*keep*/"autocode":{}}')
            let mode = "ok"
            let committed = false
            const run = spyOn(windowsProcess, "runWindowsCredentialOperation").mockImplementation(async (request, options) => {
                expect(options?.expectedSid).toBe(pin.sid)
                if (!("authenticationId" in request)) throw new Error("Missing pin")
                expect(request.authenticationId).toBe(pin.authenticationId)
                const stamp = raw === undefined ? "missing" : createHash("sha256").update(raw).digest("hex").toUpperCase()
                if (request.operation === "profile-config-read") {
                    if (mode === "unsafe" || (mode === "post-denied" && committed)) {
                        throw new windowsProcess.WindowsCredentialProcessError("denied")
                    }
                    if (raw === undefined) return { version: 1, status: "missing", nativeCode: 2 }
                    return { version: 1, status: "ok", payload: raw.toString("base64"), stamp: mode === "bad-stamp" ? "A".repeat(64) : stamp }
                }
                if (request.operation !== "profile-config-write") throw new Error("Unexpected operation")
                if (mode === "commit-denied") throw new windowsProcess.WindowsCredentialProcessError("denied")
                if (mode === "raced") raw = Buffer.from('{"external":true}')
                if (request.expectedStamp !== (raw === undefined ? "missing" : createHash("sha256").update(raw).digest("hex").toUpperCase())) {
                    throw new windowsProcess.WindowsCredentialProcessError("denied")
                }
                raw = Buffer.from(request.payload, "base64")
                committed = true
                if (mode === "uncertain") throw new windowsProcess.WindowsCredentialProcessError("failed")
                if (mode === "post-drift") raw = Buffer.from('{"external":true}')
                return { version: 1, status: "ok" }
            })
            try {
                const first = await readConfigProfileRevision()
                const result = await setConfigProfile({ ...target, provider: "windows" }, { connection: "db" }, first)
                expect(result.status).toBe("written")
                expect(raw?.toString()).toContain("/*keep*/")
                expect(raw?.toString()).toContain('"other":true')
                const call = run.mock.calls.find(([request]): boolean => request.operation === "profile-config-write")
                expect(call?.[0]).toMatchObject({ expectedStamp: first.toUpperCase(), authenticationId: pin.authenticationId })
                await expect(setConfigProfile(target, { connection: "db" }, first)).rejects.toMatchObject({ reason: "changed" })
                if (result.status !== "written") throw new Error("Expected write")
                expect((await deleteConfigProfile({ ...target, provider: "windows" }, result.revision)).status).toBe("written")
                const concurrentRevision = await readConfigProfileRevision()
                const concurrent = await Promise.allSettled([
                    setConfigProfile(target, { connection: "one" }, concurrentRevision),
                    setConfigProfile({ ...target, id: "OTHER" }, { connection: "two" }, concurrentRevision),
                ])
                expect(concurrent.filter((item): boolean => item.status === "fulfilled")).toHaveLength(1)
                expect(concurrent.filter((item): boolean => item.status === "rejected")).toHaveLength(1)
                for (const failure of ["raced", "uncertain", "post-drift", "commit-denied", "post-denied"]) {
                    mode = "ok"
                    const revision = await readConfigProfileRevision()
                    committed = false
                    mode = failure
                    expect(await setConfigProfile(target, { connection: "db", password: secret }, revision)).toEqual({ status: "drift" })
                }
                for (const failure of ["unsafe", "bad-stamp"]) {
                    mode = failure
                    await expect(readConfigProfileRevision()).rejects.toBeDefined()
                }
            } finally {
                run.mockRestore()
                identity.mockRestore()
            }
        })
    })

    test.skipIf(process.platform !== "win32")("verifies private Windows ACLs after actual config replacement", async (): Promise<void> => {
        const temp = await mkdtemp(join(tmpdir(), "autocode-config-acl-"))
        const root = join(temp, "private")
        const file = join(root, "autocode.jsonc")
        const previous = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = root
        try {
            await writeSecureWindowsFile(file, '{"other":true,/*keep*/"autocode":{}}', 1048576)
            const first = await readConfigProfileRevision()
            const written = await setConfigProfile({ ...target, provider: "windows" }, { connection: "db" }, first)
            expect(written.status).toBe("written")
            const secured = await readSecureWindowsFile(file, 1048576)
            expect(secured.status).toBe("found")
            if (secured.status !== "found" || written.status !== "written") throw new Error("Expected secure file")
            expect(secured.contents).toContain("/*keep*/")
            expect(secured.contents).toContain('"other":true')
            expect((await deleteConfigProfile({ ...target, provider: "windows" }, written.revision)).status).toBe("written")
            expect((await readSecureWindowsFile(file, 1048576)).status).toBe("found")
        } finally {
            if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previous
            await rm(temp, { recursive: true, force: true })
        }
    }, 180000)
})

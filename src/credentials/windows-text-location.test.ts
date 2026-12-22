import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PROCESS_PATH = fileURLToPath(new URL("./windows-process.ts", import.meta.url))
const PLAINTEXT_PATH = fileURLToPath(new URL("./plaintext.ts", import.meta.url))
const PROVISION_PATH = fileURLToPath(new URL("./provision.ts", import.meta.url))

test("pinned Windows legacy text mutations retain location, identity, and snapshot guards", async (): Promise<void> => {
    const source = `
        import { expect, mock } from "bun:test"
        import { createHash } from "node:crypto"
        import type { PlaintextCredentialOptions } from ${JSON.stringify(PLAINTEXT_PATH)}
        import type { WindowsCredentialProcessOptions, WindowsCredentialRequest, WindowsCredentialResponse } from ${JSON.stringify(PROCESS_PATH)}

        const path = await import("node:path")
        mock.module("node:path", (): typeof path => ({ ...path, ...path.win32, win32: path.win32, posix: path.posix, default: path.win32 }))
        const childProcess = await import("node:child_process")
        mock.module("node:child_process", (): typeof childProcess => ({
            ...childProcess, spawn(): never { throw new Error("Native process forbidden") },
        }))
        Object.defineProperty(process, "platform", { value: "win32" })
        process.env.OPENCODE_CONFIG_DIR = "C:\\\\Synthetic"

        const sid = "S-1-5-21-123"
        const authenticationId = "0000000000000001"
        const pin = { sid, authenticationId }
        const storePath = "C:\\\\Synthetic\\\\credentials\\\\profiles.json"
        const gitConfigRoot = "C:\\\\Synthetic\\\\git-repo\\\\.opencode"
        const workspaceConfigRoot = "C:\\\\Synthetic\\\\workspace\\\\.opencode"
        const gitStorePath = path.win32.join(gitConfigRoot, "credentials", "profiles.json")
        const workspaceStorePath = path.win32.join(workspaceConfigRoot, "credentials", "profiles.json")
        const original = { authorization: "synthetic-original" }
        const replacement = { authorization: "synthetic-replacement" }
        const createdPayload = Buffer.from(JSON.stringify({
            version: 1, profiles: { rest: { OLD: original, NEW: replacement } },
        })).toString("base64")
        const deletedPayload = Buffer.from(JSON.stringify({
            version: 1, profiles: { rest: { NEW: replacement } },
        })).toString("base64")
        let raw = Buffer.from(JSON.stringify({ version: 1, profiles: { rest: { OLD: original } } }))
        let fileExists = true
        let committedWrites = 0
        let resolvedPath = storePath
        let nativeResolutions = 0
        const resolutions: (PlaintextCredentialOptions | undefined)[] = []
        const calls: { request: WindowsCredentialRequest; options: WindowsCredentialProcessOptions }[] = []
        const stamp = (): string => fileExists ? createHash("sha256").update(raw).digest("hex").toUpperCase() : "missing"

        const processModule = await import(${JSON.stringify(PROCESS_PATH)})
        mock.module(${JSON.stringify(PROCESS_PATH)}, (): typeof processModule => ({
            ...processModule,
            async runWindowsCredentialOperation(request: WindowsCredentialRequest, options: WindowsCredentialProcessOptions = {}): Promise<WindowsCredentialResponse> {
                calls.push({ request, options })
                expect(options.expectedSid).toBe(sid)
                expect(request.operation === "profile-file-read" || request.operation === "profile-file-write").toBe(true)
                if (request.operation !== "profile-file-read" && request.operation !== "profile-file-write") throw new Error("Unexpected helper operation")
                expect(request.path).toBe(resolvedPath)
                expect(request.authenticationId).toBe(authenticationId)
                if (request.operation === "profile-file-read") {
                    if (!fileExists) return { version: 1, status: "missing", nativeCode: 2 }
                    return { version: 1, status: "ok", payload: raw.toString("base64"), stamp: stamp() }
                }
                if (request.expectedStamp !== stamp()) throw new processModule.WindowsCredentialProcessError("denied")
                raw = Buffer.from(request.payload, "base64")
                fileExists = true
                committedWrites++
                return { version: 1, status: "ok" }
            },
        }))
        const plaintext = await import(${JSON.stringify(PLAINTEXT_PATH)})
        mock.module(${JSON.stringify(PLAINTEXT_PATH)}, (): typeof plaintext => ({
            ...plaintext,
            async resolveTextCredentialStorePath(options?: PlaintextCredentialOptions): Promise<string> {
                resolutions.push(options)
                return resolvedPath
            },
            async resolvePlaintextCredentialStorePath(): Promise<string> {
                nativeResolutions++
                throw new Error("Native resolver forbidden")
            },
        }))
        const { createPinnedWindowsPlaintextProvider, writePinnedWindowsPlaintextProfile,
            deletePinnedWindowsPlaintextProfile } = await import(${JSON.stringify(PROVISION_PATH)})
        const writes = (): typeof calls => calls.filter((call): boolean => call.request.operation === "profile-file-write")

        const firstStamp = stamp()
        const provider = await createPinnedWindowsPlaintextProvider(pin)
        expect(await provider.read("rest", "OLD")).toEqual({ status: "found", profile: original })
        expect(await provider.read("rest", "NEW")).toEqual({ status: "missing" })
        expect(await provider.enumerate?.("rest")).toEqual(["OLD"])
        expect(await provider.enumerate?.("ssh")).toEqual([])
        await writePinnedWindowsPlaintextProfile(provider, "rest", "new", replacement,
            { kind: "rest", id: "NEW", status: "missing" }, pin)
        expect(writes()).toHaveLength(1)
        expect(JSON.parse(raw.toString("utf8")).profiles.rest).toEqual({ OLD: original, NEW: replacement })
        expect(await provider.read("rest", "NEW")).toEqual({ status: "missing" })

        const secondStamp = stamp()
        const refreshed = await createPinnedWindowsPlaintextProvider(pin)
        expect(await refreshed.enumerate?.("rest")).toEqual(["OLD", "NEW"])
        expect(await refreshed.read("rest", "NEW")).toEqual({ status: "found", profile: replacement })
        const found = { kind: "rest" as const, id: "OLD", status: "found" as const, profile: original }
        const stale = { ...found, profile: replacement }
        const mismatched = { ...found, id: "NEW" }
        const wrongSid = { ...pin, sid: "S-1-5-21-456" }
        const wrongAuthentication = { ...pin, authenticationId: "0000000000000002" }
        for (const wrongPin of [wrongSid, wrongAuthentication]) {
            await expect(writePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", replacement, found, wrongPin)).rejects.toMatchObject({ code: "denied" })
            await expect(deletePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", found, wrongPin)).rejects.toMatchObject({ code: "denied" })
            expect(writes()).toHaveLength(1)
        }
        for (const { guard, error } of [
            { guard: stale, error: { code: "failed", reason: "changed" } },
            { guard: mismatched, error: { code: "invalid" } },
        ]) {
            await expect(writePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", replacement, guard, pin)).rejects.toMatchObject(error)
            expect(writes()).toHaveLength(1)
            await expect(deletePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", guard, pin)).rejects.toMatchObject(error)
            expect(writes()).toHaveLength(1)
        }
        resolvedPath = "C:\\\\Other\\\\credentials\\\\profiles.json"
        await expect(writePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", replacement, found, pin)).rejects.toMatchObject({ code: "denied" })
        await expect(deletePinnedWindowsPlaintextProfile(refreshed, "rest", "OLD", found, pin)).rejects.toMatchObject({ code: "denied" })
        expect(writes()).toHaveLength(1)
        resolvedPath = storePath
        await deletePinnedWindowsPlaintextProfile(refreshed, "rest", "old", found, pin)
        expect(writes()).toHaveLength(2)
        expect(calls).toEqual([
            { request: { operation: "profile-file-read", path: storePath, authenticationId }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-write", path: storePath, authenticationId,
                expectedStamp: firstStamp, payload: createdPayload }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-read", path: storePath, authenticationId }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-write", path: storePath, authenticationId,
                expectedStamp: secondStamp, payload: deletedPayload }, options: { expectedSid: sid } },
        ])
        expect(JSON.parse(raw.toString("utf8")).profiles.rest).toEqual({ NEW: replacement })
        expect(resolutions.length).toBeGreaterThan(0)
        expect(resolutions.every((options): boolean => options?.expectedSid === sid)).toBe(true)
        expect(nativeResolutions).toBe(0)

        fileExists = false
        raw = Buffer.alloc(0)
        process.env.OPENCODE_CONFIG_DIR = gitConfigRoot
        resolvedPath = gitStorePath
        const initialCallCount = calls.length
        const initialResolutionCount = resolutions.length
        const missingProvider = await createPinnedWindowsPlaintextProvider(pin)
        expect(await missingProvider.read("rest", "FRESH")).toEqual({ status: "missing" })
        expect(await missingProvider.enumerate?.("rest")).toEqual([])
        await writePinnedWindowsPlaintextProfile(missingProvider, "rest", "FRESH", original,
            { kind: "rest", id: "FRESH", status: "missing" }, pin)
        const missingPayload = Buffer.from(JSON.stringify({
            version: 1, profiles: { rest: { FRESH: original } },
        })).toString("base64")
        expect(fileExists).toBe(true)
        expect(raw.toString("base64")).toBe(missingPayload)
        expect(committedWrites).toBe(3)

        process.env.OPENCODE_CONFIG_DIR = workspaceConfigRoot
        resolvedPath = workspaceStorePath
        raw = Buffer.from(missingPayload, "base64")
        const staleStamp = stamp()
        const staleProvider = await createPinnedWindowsPlaintextProvider(pin)
        raw = Buffer.from(JSON.stringify({
            version: 1, profiles: { rest: { FRESH: original, OTHER: replacement } },
        }))
        expect(stamp()).not.toBe(staleStamp)
        const externalBytes = Buffer.from(raw)
        const writesBeforeStale = committedWrites
        await expect(writePinnedWindowsPlaintextProfile(staleProvider, "rest", "FRESH", replacement,
            { kind: "rest", id: "FRESH", status: "found", profile: original }, pin)).rejects.toMatchObject({ code: "denied" })
        expect(committedWrites).toBe(writesBeforeStale)
        expect(raw).toEqual(externalBytes)
        const stalePayload = Buffer.from(JSON.stringify({
            version: 1, profiles: { rest: { FRESH: replacement } },
        })).toString("base64")
        expect(calls.slice(initialCallCount)).toEqual([
            { request: { operation: "profile-file-read", path: gitStorePath, authenticationId }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-write", path: gitStorePath, authenticationId,
                expectedStamp: "missing", payload: missingPayload }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-read", path: workspaceStorePath, authenticationId }, options: { expectedSid: sid } },
            { request: { operation: "profile-file-write", path: workspaceStorePath, authenticationId,
                expectedStamp: staleStamp, payload: stalePayload }, options: { expectedSid: sid } },
        ])
        expect(resolutions.slice(initialResolutionCount)).toEqual([
            { expectedSid: sid }, { expectedSid: sid }, { expectedSid: sid }, { expectedSid: sid },
        ])
        expect(nativeResolutions).toBe(0)
    `
    const directory = await mkdtemp(join(tmpdir(), "autocode-text-location-"))
    try {
        const script = join(directory, "text-location.ts")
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

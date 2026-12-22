import { describe, expect, mock, test } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteConfigProfile, readConfigProfileRevision, setConfigProfile } from "./config-profile-writer"
import {
    createPlaintextCredentialProvider, readPlaintextCredentialStore,
    resolvePlaintextCredentialStorePath, resolveTextCredentialStorePath,
} from "./plaintext"
import { deletePlaintextProfile, writePlaintextProfile } from "./provision"
import { createCredentialResolver } from "./resolver"
import { CredentialError, type CredentialErrorCode, type CredentialKind, type CredentialProvider, type CredentialReadResult } from "./types"

const SECRET = "synthetic-plaintext-location-secret"
const selected = { connection: "fixture-database", password: SECRET }
const sibling = { connection: "fixture-sibling" }
const rest = { authorization: "synthetic-sibling-secret" }

async function withLocation(
    location: "git" | "workspace", action: (root: string, temp: string) => Promise<void>,
): Promise<void> {
    const created = await mkdtemp(join(tmpdir(), "autocode-plaintext-location-"))
    const temp = await realpath(created)
    const root = join(temp, "config")
    const previousCwd = process.cwd()
    const previousConfig = process.env.OPENCODE_CONFIG_DIR
    try {
        await mkdir(root, { mode: 0o700 })
        if (process.platform !== "win32") await chmod(root, 0o700)
        if (location === "git") await mkdir(join(temp, ".git"))
        else process.chdir(temp)
        process.env.OPENCODE_CONFIG_DIR = root
        await action(root, temp)
    } finally {
        process.chdir(previousCwd)
        if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = previousConfig
        await rm(created, { recursive: true, force: true })
    }
}

async function expectRedactedError(action: () => Promise<unknown>, code: CredentialErrorCode, root: string): Promise<void> {
    let failure: unknown
    try { await action() } catch (error: unknown) { failure = error }
    expect(failure).toBeInstanceOf(CredentialError)
    if (!(failure instanceof CredentialError)) throw new Error("Expected credential error")
    expect(failure.code).toBe(code)
    expect(failure.message).toBe(new CredentialError(code).message)
    expect(failure.cause).toBeUndefined()
    expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toContain(SECRET)
    expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toContain(root)
}

async function snapshotTree(path: string): Promise<unknown> {
    const metadata = await lstat(path)
    const mode = metadata.mode
    if (metadata.isSymbolicLink()) return { mode, link: await readlink(path) }
    if (metadata.isFile()) return { mode, contents: (await readFile(path)).toString("base64") }
    if (!metadata.isDirectory()) return { mode }
    const entries = (await readdir(path)).sort()
    return { mode, entries: await Promise.all(entries.map(async (name): Promise<unknown> => ({
        name, value: await snapshotTree(join(path, name)),
    }))) }
}

async function expectNativeRejection(action: () => Promise<unknown>, root: string, temp: string): Promise<void> {
    const before = await snapshotTree(temp)
    await expectRedactedError(action, "unsafe_location", root)
    expect(await snapshotTree(temp)).toEqual(before)
}

describe("legacy plaintext credential locations", (): void => {
    for (const location of ["git", "workspace"] as const) {
        test(`keeps native location guards in a ${location} root without writes`, async (): Promise<void> => {
            await withLocation(location, async (root, temp): Promise<void> => {
                const storePath = join(root, "credentials", "profiles.json")
                expect(await resolveTextCredentialStorePath()).toBe(storePath)
                expect(await resolveTextCredentialStorePath({ globalConfigRoot: root })).toBe(storePath)
                await expectNativeRejection((): Promise<string> => resolvePlaintextCredentialStorePath(), root, temp)
                await expectNativeRejection((): Promise<string> => resolvePlaintextCredentialStorePath({ globalConfigRoot: root }), root, temp)
                await expectNativeRejection((): Promise<string> => readConfigProfileRevision(undefined, "native"), root, temp)
                if (process.platform === "win32") {
                    const pin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
                    await expectNativeRejection(() => readConfigProfileRevision(pin, "native"), root, temp)
                    await expectNativeRejection(() => setConfigProfile(
                        { provider: "windows", kind: "db", id: "PROFILE" }, { connection: "fixture-database" }, "missing", pin,
                    ), root, temp)
                }
                for (const provider of ["linux", "windows"] as const) {
                    const target = { provider, kind: "db" as const, id: "PROFILE" }
                    const profile = provider === "linux" ? {} : { connection: "fixture-database" }
                    await expectNativeRejection(() => setConfigProfile(target, profile, "missing"), root, temp)
                    await expectNativeRejection(() => deleteConfigProfile(target, "missing"), root, temp)
                }
                expect(await readdir(root)).toEqual([])
            })
        })

        test.skipIf(process.platform === "win32")(`writes, reads and guarded-deletes legacy profiles in a ${location} root`, async (): Promise<void> => {
            await withLocation(location, async (root, temp): Promise<void> => {
                const options = { globalConfigRoot: root }
                const storePath = join(root, "credentials", "profiles.json")
                const provider = createPlaintextCredentialProvider(options)
                expect(await readPlaintextCredentialStore(options)).toEqual({ status: "missing" })
                expect(await provider.read("db", "SELECTED")).toEqual({ status: "missing" })
                expect(await provider.enumerate?.("db")).toEqual([])
                const pinnedOptions = { ...options, expectedSid: "S-1-5-21-123" }
                await expectRedactedError(() => readPlaintextCredentialStore(pinnedOptions), "unsupported", root)
                await expectRedactedError(() => writePlaintextProfile("db", "SELECTED", selected, pinnedOptions), "unsupported", root)
                expect(await readdir(root)).toEqual([])

                await writePlaintextProfile("db", "SELECTED", selected, options)
                await writePlaintextProfile("db", "OTHER", sibling, options)
                await writePlaintextProfile("rest", "SELECTED", rest, options)
                expect((await stat(join(root, "credentials"))).mode & 0o7777).toBe(0o700)
                expect((await stat(storePath)).mode & 0o7777).toBe(0o600)
                const original = await readFile(storePath, "utf8")
                const store = await readPlaintextCredentialStore(options)
                expect(store.status).toBe("found")
                if (store.status !== "found") throw new Error("Expected plaintext store")
                expect(store.store.profiles.db).toEqual({ SELECTED: selected, OTHER: sibling })
                expect(store.store.profiles.rest).toEqual({ SELECTED: rest })
                expect(await provider.read("db", "SELECTED")).toEqual({ status: "found", profile: selected })
                expect(await provider.read("db", "MISSING")).toEqual({ status: "missing" })
                expect(await provider.read("rest", "SELECTED")).toEqual({ status: "found", profile: rest })
                expect(await provider.enumerate?.("db")).toEqual(["OTHER", "SELECTED"])
                expect(await provider.enumerate?.("rest")).toEqual(["SELECTED"])

                await expectNativeRejection((): Promise<string> => resolvePlaintextCredentialStorePath(options), root, temp)
                expect(await readFile(storePath, "utf8")).toBe(original)
                await expect(deletePlaintextProfile("db", "SELECTED", options, {
                    kind: "db", id: "SELECTED", status: "found", profile: sibling,
                })).rejects.toMatchObject({ code: "failed", reason: "changed" })
                expect(await readFile(storePath, "utf8")).toBe(original)
                await deletePlaintextProfile("db", "SELECTED", options, {
                    kind: "db", id: "SELECTED", status: "found", profile: selected,
                })
                const after = await readPlaintextCredentialStore(options)
                expect(after.status).toBe("found")
                if (after.status !== "found") throw new Error("Expected plaintext store")
                expect(after.store.profiles.db).toEqual({ OTHER: sibling })
                expect(after.store.profiles.rest).toEqual({ SELECTED: rest })
                expect(await provider.read("db", "SELECTED")).toEqual({ status: "missing" })
                expect(await provider.enumerate?.("db")).toEqual(["OTHER"])
                expect(await provider.read("rest", "SELECTED")).toEqual({ status: "found", profile: rest })
                expect(await readFile(storePath, "utf8")).not.toContain(SECRET)
                expect((await stat(storePath)).mode & 0o7777).toBe(0o600)
            })
        })

        test.skipIf(process.platform === "win32")(`rejects nonprivate legacy stores in a ${location} root`, async (): Promise<void> => {
            await withLocation(location, async (root): Promise<void> => {
                const options = { globalConfigRoot: root }
                const directory = join(root, "credentials")
                const storePath = join(directory, "profiles.json")
                await writePlaintextProfile("db", "SELECTED", selected, options)
                const original = await readFile(storePath, "utf8")
                const provider = createPlaintextCredentialProvider(options)
                await chmod(storePath, 0o644)
                await expectRedactedError(() => readPlaintextCredentialStore(options), "denied", root)
                await expectRedactedError(() => provider.read("db", "SELECTED"), "denied", root)
                await expectRedactedError(() => provider.enumerate!("db"), "denied", root)
                expect(await readFile(storePath, "utf8")).toBe(original)
                await chmod(storePath, 0o600)
                await chmod(directory, 0o755)
                await expectRedactedError(() => readPlaintextCredentialStore(options), "denied", root)
                await expectRedactedError(() => writePlaintextProfile("db", "OTHER", sibling, options), "denied", root)
                expect(await readFile(storePath, "utf8")).toBe(original)
                await chmod(directory, 0o700)
            })
        })
    }
})

describe("explicit text credential resolver", (): void => {
    for (const platform of ["win32", "linux"] as const) {
        test(`${platform} reads and enumerates text without native fallback`, async (): Promise<void> => {
            const nativeProvider = (): CredentialProvider => ({
                read: mock(async (): Promise<CredentialReadResult> => ({ status: "found", profile: sibling })),
                enumerate: mock(async (): Promise<string[]> => ["NATIVE"]),
            })
            const windows = nativeProvider()
            const linux = nativeProvider()
            const text: CredentialProvider = {
                read: mock(async (_kind: CredentialKind, id: string): Promise<CredentialReadResult> =>
                    id === "SELECTED" ? { status: "found", profile: selected } : { status: "missing" }),
                enumerate: mock(async (_kind: CredentialKind): Promise<string[]> => ["SELECTED"]),
            }
            const resolver = createCredentialResolver({
                provider: "text", platform, providers: { text, windows, linux },
                warn: mock((_message: string): void => {}),
            })

            expect(await resolver.resolve("db", "selected")).toEqual({ kind: "db", provider: "text", profile: selected })
            expect(await resolver.enumerate?.("db")).toEqual({ ids: ["SELECTED"], unavailableProviders: [] })
            await expect(resolver.resolve("db", "missing")).rejects.toMatchObject({ code: "missing" })
            expect(text.read).toHaveBeenCalledTimes(2)
            expect(text.read).toHaveBeenCalledWith("db", "SELECTED")
            expect(text.read).toHaveBeenCalledWith("db", "MISSING")
            expect(text.enumerate).toHaveBeenCalledTimes(1)
            expect(text.enumerate).toHaveBeenCalledWith("db")
            for (const native of [windows, linux]) {
                expect(native.read).not.toHaveBeenCalled()
                expect(native.enumerate).not.toHaveBeenCalled()
            }
        })
    }
})

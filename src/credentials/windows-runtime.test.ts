import { describe, expect, test } from "bun:test"
import { parseGlobalCredentialProfiles } from "../config"
import { listCredentialProfiles } from "./lookup"
import { createCredentialResolver } from "./resolver"
import { CredentialError, type CredentialKind, type CredentialReadResult } from "./types"
import { createWindowsRuntimeProvider } from "./windows-runtime"
import type { WindowsCredentialPairReadResult, WindowsProfilePin } from "./windows"

const PIN: WindowsProfilePin = { sid: "S-1-5-21-1", authenticationId: "0000000000000001" }
const STAMP = "A".repeat(64)

function fixture(): {
    resolver: ReturnType<typeof createCredentialResolver>
    pairs: Map<string, WindowsCredentialPairReadResult>
    legacy: Map<string, CredentialReadResult>
    metadata: Record<string, unknown>
    failMetadata: () => void
} {
    const pairs = new Map<string, WindowsCredentialPairReadResult>()
    const legacy = new Map<string, CredentialReadResult>()
    const metadata: Record<string, unknown> = {}
    let metadataDenied = false
    const key = (kind: CredentialKind, id: string): string => `${kind}/${id}`
    const provider = createWindowsRuntimeProvider("C:\\SyntheticGlobal", {
        async getPin(): Promise<WindowsProfilePin> { return PIN },
        async readMetadata(root, pin) {
            expect(root).toBe("C:\\SyntheticGlobal")
            expect(pin).toEqual(PIN)
            if (metadataDenied) throw new CredentialError("denied")
            try {
                return parseGlobalCredentialProfiles(JSON.stringify({ autocode: { credentials: { windows: metadata } } })).windows ?? {}
            } catch {
                throw new CredentialError("invalid")
            }
        },
        async readPair(kind, id, pin) {
            expect(pin).toEqual(PIN)
            return pairs.get(key(kind, id)) ?? { status: "missing" }
        },
        async enumeratePairs(kind, pin) {
            expect(pin).toEqual(PIN)
            return [...pairs.keys()].filter((entry): boolean => entry.startsWith(`${kind}/`)).map((entry): string => entry.slice(kind.length + 1))
        },
        legacyProvider(pin) {
            expect(pin).toEqual(PIN)
            return {
                async read(kind, id) { return legacy.get(key(kind, id)) ?? { status: "missing" } },
                async enumerate(kind) {
                    return [...legacy.keys()].filter((entry): boolean => entry.startsWith(`${kind}/`))
                        .map((entry): string => entry.slice(kind.length + 1))
                },
            }
        },
    })
    const resolver = createCredentialResolver({
        platform: "win32",
        providers: {
            windows: provider,
            text: {
                async read(kind, id) {
                    if (id !== "FALLBACK") return { status: "missing" }
                    return { status: "found", profile: kind === "db" ? { connection: "text-only" } : {} }
                },
                async enumerate() { return ["FALLBACK"] },
            },
        },
        warn(): void {},
    })
    return { resolver, pairs, legacy, metadata, failMetadata(): void { metadataDenied = true } }
}

describe("Windows split runtime provider", (): void => {
    test("assembles each kind before validation and discovers split and config-only profiles", async (): Promise<void> => {
        const { resolver, pairs, metadata } = fixture()
        Object.assign(metadata, {
            ssh: { SPLIT: { host: "host", port: "22" }, CONFIG: { host: "config-only" } },
            db: { SPLIT: { connection: "db" } },
            rest: { SPLIT: {} },
        })
        for (const kind of ["ssh", "db", "rest"] as const) {
            pairs.set(`${kind}/SPLIT`, { status: "found", pair: { username: "user", password: "secret" }, stamp: STAMP })
            const result = await resolver.resolve(kind, "split")
            expect(result.provider).toBe("windows")
            expect(result.profile).toMatchObject({ username: "user", password: "secret" })
            expect((await resolver.enumerate!(kind)).ids).toContain("SPLIT")
        }
        expect((await resolver.resolve("ssh", "config")).profile).toEqual({ host: "config-only" })
        expect((await listCredentialProfiles(resolver)).profiles.map(({ kind, id }): string => `${kind}/${id}`))
            .toEqual(["db/FALLBACK", "db/SPLIT", "rest/SPLIT", "ssh/CONFIG", "ssh/SPLIT"])
    })

    test("v2 takes precedence, legacy remains whole, and incomplete sources never merge", async (): Promise<void> => {
        const { resolver, pairs, legacy, metadata } = fixture()
        Object.assign(metadata, { db: { BOTH: { connection: "configured" } } })
        legacy.set("db/BOTH", { status: "found", profile: { connection: "legacy", password: "old" } })
        expect((await resolver.resolve("db", "BOTH")).profile).toEqual({ connection: "legacy", password: "old" })
        pairs.set("db/BOTH", { status: "found", pair: { username: "new", password: "new-secret" }, stamp: STAMP })
        expect((await resolver.resolve("db", "BOTH")).profile).toEqual({
            connection: "configured", username: "new", password: "new-secret",
        })
        pairs.set("db/FALLBACK", { status: "found", pair: { username: "native", password: "native-secret" }, stamp: STAMP })
        expect(await resolver.resolve("db", "FALLBACK")).toEqual({
            kind: "db", provider: "text", profile: { connection: "text-only" },
        })
        expect((await resolver.enumerate!("db")).ids).toEqual(["BOTH", "FALLBACK"])
        pairs.delete("db/FALLBACK")
        legacy.set("db/FALLBACK", { status: "found", profile: { username: "legacy-only" } })
        expect((await resolver.resolve("db", "FALLBACK")).profile).toEqual({ connection: "text-only" })
    })

    test("resolves independently optional native fields without adding empty fields", async (): Promise<void> => {
        const { resolver, pairs, metadata } = fixture()
        Object.assign(metadata, {
            ssh: { PROFILE: { host: "host", keyfile: "key" } },
            db: { PROFILE: { connection: "db" } },
            rest: { PROFILE: { authorization: "Bearer token" } },
        })
        pairs.set("ssh/PROFILE", { status: "found", pair: { username: "user" }, stamp: STAMP })
        pairs.set("db/PROFILE", { status: "found", pair: { password: "" }, stamp: STAMP })
        pairs.set("rest/PROFILE", { status: "found", pair: { username: "" }, stamp: STAMP })
        expect((await resolver.resolve("ssh", "PROFILE")).profile).toEqual({ host: "host", keyfile: "key", username: "user" })
        expect((await resolver.resolve("db", "PROFILE")).profile).toEqual({ connection: "db", password: "" })
        expect((await resolver.resolve("rest", "PROFILE")).profile).toEqual({ authorization: "Bearer token", username: "" })
    })

    test("config errors fail closed and native unavailability does not merge metadata", async (): Promise<void> => {
        const { resolver, pairs, metadata, failMetadata } = fixture()
        Object.assign(metadata, { db: { PROFILE: { connection: "metadata" } } })
        pairs.set("db/PROFILE", { status: "unavailable" })
        await expect(resolver.resolve("db", "PROFILE")).rejects.toMatchObject({ code: "missing" })
        pairs.set("db/PROFILE", { status: "found", pair: { username: "user", password: "secret" }, stamp: STAMP })
        failMetadata()
        await expect(resolver.resolve("db", "PROFILE")).rejects.toMatchObject({ code: "denied" })
        expect((await resolver.enumerate!("db")).unavailableProviders).toContain("windows")
    })

    test("rejects credentials in Windows metadata without leaking their values", async (): Promise<void> => {
        const { resolver, pairs, metadata } = fixture()
        const secret = "synthetic-metadata-secret"
        Object.assign(metadata, { db: { PROFILE: { connection: "db", password: secret } } })
        pairs.set("db/PROFILE", { status: "found", pair: { username: "user", password: "native" }, stamp: STAMP })
        const error: unknown = await resolver.resolve("db", "PROFILE").catch((caught: unknown): unknown => caught)
        expect(error).toMatchObject({ code: "invalid" })
        expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(secret)
    })
})

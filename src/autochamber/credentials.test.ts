import { describe, expect, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import type { OpencodeClient } from "@opencode-ai/sdk"
import { createCredentialResolver } from "../credentials/resolver"
import { LinuxProfilePartialError, type LinuxProfileWriteGuard } from "../credentials/linux"
import { CredentialError, type CredentialKind, type CredentialProvider, type CredentialProviderPolicy, type CredentialReadResult } from "../credentials/types"
import type { WindowsProfilePin } from "../credentials/windows"
import { serializeCredentialEnvelope } from "../credentials/validation"
import { createWindowsCredentialOperation, type CredentialChildDependencies } from "../credentials/windows-process"
import { createAutocodeDbSchemasTool } from "../tools/autocode_db"
import { createAutocodeRestTool } from "../tools/autocode_rest"
import { createAutocodeSshCommandTool } from "../tools/autocode_ssh"
import { createToolContext } from "../tools/test_context"
import type { DbConfig } from "../utils/db"
import type { SshChannelLike, SshConnectionPool, SshResolvedConfig } from "../utils/ssh"
import {
    createCredentialProfileService,
    type CredentialProfileSummary,
    type CredentialServiceErrorCode,
    type CredentialServiceProvider,
    type CredentialServiceResult,
    type CredentialWritePrecondition,
} from "./credentials"

const SECRET = "fixture-secret-canary"
const USER = "fixture-user-canary"
const SID = "S-1-5-21-123"
const AUTHENTICATION_ID = "0000000000000001"

type Fields = Record<string, string>
type Stores = Record<CredentialServiceProvider, Map<string, Fields>>

function fixtureStamp(fields: unknown): string {
    return createHash("sha256").update(JSON.stringify(fields)).digest("hex").toUpperCase()
}

function success<T>(result: CredentialServiceResult<T>): T {
    if (!result.ok) throw new Error(`Unexpected service error: ${result.error.code}`)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    return result.data
}

function expectFailure<T>(result: CredentialServiceResult<T>, code: CredentialServiceErrorCode): void {
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("Expected service failure")
    expect(result.error.code).toBe(code)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(JSON.stringify(result)).not.toContain(USER)
}

function fixture(
    platform: NodeJS.Platform = "linux",
    initialPolicy: CredentialProviderPolicy = "text",
    writeWindows?: (kind: CredentialKind, id: string, fields: Fields, pin: Readonly<WindowsProfilePin>, expectedStamp: string) => Promise<void>,
    enableLinux: boolean = false,
) {
    const stores: Stores = { text: new Map(), windows: new Map(), linux: new Map() }
    const writes: Array<{ provider: CredentialServiceProvider; kind: CredentialKind; id: string; fields: Fields; expected?: CredentialWritePrecondition; sid?: string; pin?: Readonly<WindowsProfilePin> }> = []
    const reads: Array<{ provider: CredentialServiceProvider; kind: CredentialKind; id: string }> = []
    const identities: Array<string | undefined> = []
    let policy = initialPolicy
    let sid = SID
    const authenticationId = AUTHENTICATION_ID
    const provider = (name: CredentialServiceProvider): CredentialProvider => ({
        async enumerate(kind: CredentialKind): Promise<string[]> {
            return [...stores[name].keys()].filter((key: string): boolean => key.startsWith(`${kind}/`))
                .map((key: string): string => key.slice(kind.length + 1))
        },
        async read(kind: CredentialKind, id: string) {
            reads.push({ provider: name, kind, id })
            const fields = stores[name].get(`${kind}/${id}`)
            return fields === undefined ? { status: "missing" as const } : { status: "found" as const, profile: { ...fields } }
        },
    })
    const plaintext = provider("text")
    const linux = provider("linux")
    const windows = provider("windows")
    const service = createCredentialProfileService({
        platform,
        expectedSid: platform === "win32" ? SID : undefined,
        loadPolicy: async (): Promise<CredentialProviderPolicy> => policy,
        getWindowsIdentity: async (expected?: string): Promise<WindowsProfilePin> => {
            identities.push(expected)
            return { sid, authenticationId }
        },
        createProvider: async (name: CredentialServiceProvider): Promise<CredentialProvider> =>
            name === "text" ? plaintext : name === "windows" ? windows : linux,
        windowsInventoryComplete: true,
        ...(enableLinux ? { linuxWriter: {
            async write(kind: CredentialKind, id: string, profile: unknown, guard: { status: "missing" | "found"; profile?: unknown }): Promise<void> {
                const key = `${kind}/${id}`
                const current = stores.linux.get(key)
                if (guard.status === "missing" ? current !== undefined : JSON.stringify(current) !== JSON.stringify(guard.profile)) throw new Error("changed")
                stores.linux.set(key, { ...profile as Fields })
            },
            async delete(kind: CredentialKind, id: string, guard: LinuxProfileWriteGuard): Promise<void> {
                const key = `${kind}/${id}`
                if (JSON.stringify(stores.linux.get(key)) !== JSON.stringify("profile" in guard ? guard.profile : undefined)) throw new Error("changed")
                stores.linux.delete(key)
            },
        } } : {}),
        getWindowsStamp: (result): string | undefined => result.status === "found" ? fixtureStamp(result.profile) : undefined,
        writePlaintextAtomic: async (kind, id, fields, expected, expectedSid, pin): Promise<void> => {
            writes.push({ provider: "text", kind, id, fields: { ...fields }, expected, sid: expectedSid, pin })
            stores.text.set(`${kind}/${id}`, { ...fields })
        },
        deletePlaintextAtomic: async (kind, id, expected): Promise<void> => {
            const current = stores.text.get(`${kind}/${id}`)
            if (expected.status !== "found" || JSON.stringify(current) !== JSON.stringify(expected.profile)) throw new Error("changed")
            stores.text.delete(`${kind}/${id}`)
        },
        deleteWindows: async (kind, id, _pin, expectedStamp): Promise<void> => {
            const current = stores.windows.get(`${kind}/${id}`)
            if (current === undefined || fixtureStamp(current) !== expectedStamp) throw new Error("changed")
            stores.windows.delete(`${kind}/${id}`)
        },
        writeWindows: async (kind, id, fields, pin, expectedStamp): Promise<void> => {
            const current = stores.windows.get(`${kind}/${id}`)
            if (expectedStamp !== (current === undefined ? "missing" : fixtureStamp(current))) throw new Error("stamp mismatch")
            await writeWindows?.(kind, id, { ...fields }, pin, expectedStamp)
            writes.push({ provider: "windows", kind, id, fields: { ...fields }, sid: pin.sid, pin })
            stores.windows.set(`${kind}/${id}`, { ...fields })
        },
    })
    const makeResolver = (provider: CredentialProviderPolicy) => createCredentialResolver({
        platform,
        provider,
        providers: { text: plaintext, windows, linux },
        warn: (): void => {},
    })
    const resolver = makeResolver(initialPolicy)
    return {
        service, stores, writes, reads, identities, resolver, makeResolver,
        setPolicy(value: CredentialProviderPolicy): void { policy = value },
        setSid(value: string): void { sid = value },
    }
}

async function create(f: ReturnType<typeof fixture>, kind: CredentialKind, id: string, fields: Fields): Promise<CredentialProfileSummary> {
    return success(await f.service.createCredentialProfile({ kind, id, provider: "text", fields, confirmPlaintext: true }))
}

function updateInput(summary: CredentialProfileSummary, fields: Record<string, unknown>) {
    return {
        kind: summary.kind, id: summary.id, provider: summary.provider, revision: summary.revision,
        confirmPlaintext: true, fields,
    }
}

describe("AutoChamber credential profiles", (): void => {
    test.each([
        { kind: "db" as const, fields: { connection: "postgres://localhost/example" } as Fields, field: "connection", value: "postgres://localhost/updated" },
        { kind: "ssh" as const, fields: { host: "example.test", password: SECRET } as Fields, field: "host", value: "updated.test" },
        { kind: "rest" as const, fields: { authorization: SECRET } as Fields, field: "authorization", value: "updated" },
    ])("creates and updates $kind without write confirmation", async ({ kind, fields, field, value }): Promise<void> => {
        const f = fixture()
        const created = await create(f, kind, "profile", fields)
        const updated = success(await f.service.updateCredentialProfile({
            kind, id: created.id, provider: "text", revision: created.revision, confirmPlaintext: true,
            fields: { [field]: { op: "set", value } },
        }))
        expect(updated.revision).not.toBe(created.revision)
        expect(f.stores.text.get(`${kind}/PROFILE`)?.[field]).toBe(value)
    })

    test.each([
        { kind: "db" as const, fields: { connection: "postgres://localhost/example" } as Fields },
        { kind: "ssh" as const, fields: { host: "example.test", password: SECRET } as Fields },
        { kind: "rest" as const, fields: { authorization: SECRET } as Fields },
    ])("deletes only confirmed, current $kind profile", async ({ kind, fields }): Promise<void> => {
        const f = fixture()
        const selected = await create(f, kind, "selected", fields)
        await create(f, kind, "other", fields)
        const otherKind = kind === "rest" ? "db" : "rest"
        const otherFields: Fields = otherKind === "db" ? { connection: "postgres://localhost/example" } : { authorization: SECRET }
        await create(f, otherKind, "selected", otherFields)
        const request = { kind, id: selected.id, provider: selected.provider, revision: selected.revision, confirm: true }
        expectFailure(await f.service.deleteCredentialProfile({ ...request, confirm: false }), "confirmation_required")
        expectFailure(await f.service.deleteCredentialProfile({ ...request, revision: "x".repeat(43) }), "stale_revision")
        expect(f.stores.text.has(`${kind}/SELECTED`)).toBe(true)
        expect(success(await f.service.deleteCredentialProfile(request))).toEqual({ deleted: true })
        expect(f.stores.text.has(`${kind}/SELECTED`)).toBe(false)
        expect(f.stores.text.has(`${kind}/OTHER`)).toBe(true)
        expect(f.stores.text.has(`${otherKind}/SELECTED`)).toBe(true)
    })

    test("deletes only the pinned Windows profile", async (): Promise<void> => {
        const f = fixture("win32", "windows")
        f.stores.windows.set("db/SELECTED", { connection: "postgres://localhost/selected" })
        f.stores.windows.set("db/OTHER", { connection: "postgres://localhost/other" })
        const selected = success(await f.service.listCredentialProfiles()).profiles.find((row): boolean => row.id === "SELECTED")
        if (!selected) throw new Error("Profile unavailable")
        success(await f.service.deleteCredentialProfile({
            kind: "db", id: selected.id, provider: "windows", revision: selected.revision, confirm: true,
        }))
        expect(f.stores.windows.has("db/SELECTED")).toBe(false)
        expect(f.stores.windows.has("db/OTHER")).toBe(true)
    })

    test("lists SSH and DB non-secret values from Windows credentials", async (): Promise<void> => {
        const f = fixture("win32", "windows")
        f.stores.windows.set("ssh/SERVER", {
            host: "server.example.test", username: USER, port: "2222", keyfile: "/keys/id",
            agent: "agent-socket", password: SECRET, keypass: `${SECRET}-passphrase`,
        })
        f.stores.windows.set("db/DATABASE", { connection: "postgres://private/database", username: "private-db-user", password: SECRET })
        f.stores.windows.set("rest/API", { authorization: SECRET })
        const listing = success(await f.service.listCredentialProfiles())
        const ssh = listing.profiles.find((profile): boolean => profile.kind === "ssh")
        expect(ssh?.values).toEqual({
            host: "server.example.test", username: USER, port: "2222", keyfile: "/keys/id", agent: "agent-socket",
        })
        expect(listing.profiles.find((profile): boolean => profile.kind === "db")?.values).toEqual({
            connection: "postgres://private/database", username: "private-db-user",
        })
        expect(listing.profiles.find((profile): boolean => profile.kind === "rest")?.values).toBeUndefined()
        expect(JSON.stringify(listing)).not.toContain(SECRET)
    })

    test("rejects non-numeric and out-of-range SSH ports on create and update", async (): Promise<void> => {
        const f = fixture()
        const created = await create(f, "ssh", "server", { host: "server.example.test", password: SECRET, port: "22" })
        for (const port of ["0", "65536", "2e2", "22.5", "-1", " 22", "22 ", "abc"]) {
            expectFailure(await f.service.createCredentialProfile({
                kind: "ssh", id: "other", provider: "text", confirmPlaintext: true,
                fields: { host: "server.example.test", password: SECRET, port },
            }), "invalid_request")
            expectFailure(await f.service.updateCredentialProfile(updateInput(created, { port: { op: "set", value: port } })), "invalid_request")
        }
        expect(f.stores.text.get("ssh/SERVER")?.port).toBe("22")
        success(await f.service.updateCredentialProfile(updateInput(created, { port: { op: "set", value: "65535" } })))
        expect(f.stores.text.get("ssh/SERVER")?.port).toBe("65535")
    })

    test("reports a canonical create destination using policy and writable inventory", async (): Promise<void> => {
        expect(success(await fixture("win32", "auto").service.listCredentialProfiles()).createDestination).toBe("windows")
        expect(success(await fixture("linux", "auto").service.listCredentialProfiles()).createDestination).toBe("text")
        expect(success(await fixture("darwin", "auto").service.listCredentialProfiles()).createDestination).toBe("text")
        expect(success(await fixture("linux", "text").service.listCredentialProfiles()).createDestination).toBe("text")
        expect(success(await fixture("linux", "linux").service.listCredentialProfiles()).createDestination).toBeUndefined()
        expect(success(await fixture("linux", "windows").service.listCredentialProfiles()).createDestination).toBeUndefined()
    })

    test("blocks Windows text writes when pinned config access is unavailable", async (): Promise<void> => {
        const service = createCredentialProfileService({
            platform: "win32",
            getWindowsIdentity: async (): Promise<WindowsProfilePin> => ({ sid: SID, authenticationId: AUTHENTICATION_ID }),
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "text",
        })
        const listing = success(await service.listCredentialProfiles())
        expect(listing.createDestination).toBeUndefined()
        expect(listing.providers.find((item): boolean => item.provider === "text")?.readOnly).toBe(true)
        expectFailure(await service.createCredentialProfile({
            kind: "rest", id: "api", provider: "text", fields: { authorization: SECRET }, confirmPlaintext: true,
        }), "provider_unavailable")
    }, process.platform === "win32" ? 120_000 : 5_000)

    test("blocks Windows profile mutations without a caller-pinned, revision-guarded writer", async (): Promise<void> => {
        const fields = { authorization: SECRET }
        const service = createCredentialProfileService({
            platform: "win32",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "windows",
            getWindowsIdentity: async (): Promise<WindowsProfilePin> => ({ sid: SID, authenticationId: AUTHENTICATION_ID }),
            createProvider: async (): Promise<CredentialProvider> => ({
                enumerate: async (kind): Promise<string[]> => kind === "rest" ? ["API"] : [],
                read: async (kind, id) => kind === "rest" && id === "API"
                    ? { status: "found", profile: fields } : { status: "missing" },
            }),
            windowsInventoryComplete: true,
            getWindowsStamp: (result): string | undefined => result.status === "found" ? fixtureStamp(result.profile) : undefined,
        })
        const listing = success(await service.listCredentialProfiles())
        expect(listing.createDestination).toBeUndefined()
        expect(listing.profiles[0]).toMatchObject({ readOnly: true, configured: { authorization: true } })
        expect(listing.profiles[0].revision).toBeUndefined()
        expectFailure(await service.createCredentialProfile({
            kind: "rest", id: "other", provider: "windows", fields,
        }), "provider_unavailable")
        expectFailure(await service.updateCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: "A".repeat(43),
            fields: { authorization: { op: "set", value: "replacement" } },
        }), "provider_unavailable")
        expectFailure(await service.deleteCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: "A".repeat(43), confirm: true,
        }), "provider_unavailable")
    })

    test("reports no create destination when collision inventory is unavailable", async (): Promise<void> => {
        const service = createCredentialProfileService({
            platform: "linux",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "auto",
            createProvider: async (name): Promise<CredentialProvider> => {
                if (name === "linux") throw new Error("synthetic unavailable")
                return { enumerate: async (): Promise<string[]> => [], read: async () => ({ status: "missing" }) }
            },
            writePlaintextAtomic: async (): Promise<void> => {},
        })
        expect(success(await service.listCredentialProfiles()).createDestination).toBeUndefined()
    })

    test("logs only allowlisted inventory error categories and fails closed", async (): Promise<void> => {
        const denied = new CredentialError("denied")
        denied.message = SECRET
        denied.stack = USER
        Object.assign(denied, { profile: "PROFILE_CANARY", config: "CONFIG_CANARY" })
        const invalidCode = new CredentialError("failed")
        Object.defineProperty(invalidCode, "code", { value: SECRET })
        const getterCode = new CredentialError("failed")
        Object.defineProperty(getterCode, "code", { get: (): never => { throw new Error(SECRET) } })
        const revoked = Proxy.revocable({}, {})
        revoked.revoke()
        const warnings: unknown[][] = []
        const originalWarn = console.warn
        console.warn = (...args: unknown[]): void => { warnings.push(args) }
        try {
            for (const [error, category] of [
                [denied, "denied"], [new CredentialError("too_large"), "too_large"],
                [invalidCode, "unknown"], [getterCode, "unknown"], [revoked.proxy, "unknown"],
                [new Error(SECRET), "unknown"],
            ] as const) {
                let writes = 0
                const service = createCredentialProfileService({
                    platform: "linux",
                    loadPolicy: async (): Promise<CredentialProviderPolicy> => "text",
                    createProvider: async (): Promise<CredentialProvider> => ({
                        enumerate: async (kind): Promise<string[]> => {
                            if (kind === "db") return ["PROFILE_CANARY"]
                            throw error
                        },
                        read: async () => ({ status: "missing" }),
                    }),
                    writePlaintextAtomic: async (): Promise<void> => { writes++ },
                })
                const listing = success(await service.listCredentialProfiles())
                expect(listing.profiles).toEqual([])
                expect(listing.createDestination).toBeUndefined()
                expect(listing.providers.find((item): boolean => item.provider === "text")).toMatchObject({
                    unavailable: true, truncated: category === "too_large",
                })
                expectFailure(await service.createCredentialProfile({
                    kind: "rest", id: "PROFILE_CANARY", provider: "text",
                    fields: { authorization: SECRET }, confirmPlaintext: true,
                }), "provider_unavailable")
                expect(writes).toBe(0)
                expect(warnings.splice(0)).toEqual([
                    [`autocode: credential inventory text failed: ${category}`],
                    [`autocode: credential inventory text failed: ${category}`],
                ])
            }
        } finally {
            console.warn = originalWarn
        }
    })

    test("reports supported native storage even when Windows identity is unavailable", async (): Promise<void> => {
        let providerCalls = 0
        const service = createCredentialProfileService({
            platform: "win32",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "auto",
            getWindowsIdentity: async (): Promise<WindowsProfilePin> => { throw new Error("synthetic unavailable") },
            createProvider: async (): Promise<CredentialProvider> => { providerCalls++; throw new Error("unexpected") },
        })
        const result = success(await service.listCredentialProfiles())
        expect(result.createDestination).toBeUndefined()
        expect(result.providers.find((item): boolean => item.provider === "windows")).toMatchObject({ supported: true, unavailable: true })
        expect(result.providers.find((item): boolean => item.provider === "linux")).toMatchObject({ supported: false })
        expect(providerCalls).toBe(0)
    })

    test("reports platform support independently from provider availability", async (): Promise<void> => {
        for (const [platform, supported] of [
            ["win32", ["windows", "text"]],
            ["linux", ["linux", "text"]],
            ["darwin", ["text"]],
        ] as const) {
            const providers = success(await fixture(platform, "text").service.listCredentialProfiles()).providers
            expect(providers.filter((item): boolean => item.supported).map((item): string => item.provider)).toEqual([...supported])
            expect(providers.find((item): boolean => item.provider === "text")?.unavailable).toBe(false)
            const native = platform === "win32" ? "windows" : platform === "linux" ? "linux" : undefined
            if (native) expect(providers.find((item): boolean => item.provider === native)?.unavailable).toBe(true)
        }
    })

    test("revalidates the create destination and policy without switching after failure", async (): Promise<void> => {
        const linux = fixture("linux", "auto")
        expect(success(await linux.service.listCredentialProfiles()).createDestination).toBe("text")
        linux.setPolicy("text")
        expectFailure(await linux.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "text", expectedPolicy: "auto",
            fields: { authorization: SECRET }, confirmPlaintext: true,
        }), "stale_revision")
        expect(linux.writes).toHaveLength(0)

        const windows = fixture("win32", "auto", async (): Promise<void> => { throw new Error("synthetic failure") })
        expect(success(await windows.service.listCredentialProfiles()).createDestination).toBe("windows")
        expectFailure(await windows.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "text", expectedPolicy: "auto",
            fields: { authorization: SECRET }, confirmPlaintext: true,
        }), "provider_unavailable")
        expectFailure(await windows.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", expectedPolicy: "auto", fields: { authorization: SECRET },
        }), "write_failed")
        expect(windows.writes).toHaveLength(0)
    })

    test("rejects legacy provider values without writing", async (): Promise<void> => {
        const f = fixture("linux", "text")
        for (const provider of ["plaintext", "windows-credential-manager", "linux-secret-service"]) {
            expectFailure(await f.service.createCredentialProfile({
                kind: "rest", id: "api", provider, fields: { authorization: SECRET }, confirmPlaintext: true,
            }), "invalid_request")
        }
        expect(f.writes).toHaveLength(0)
    })

    test("resolves combined REST credentials but does not offer unsafe service writes", async (): Promise<void> => {
        const f = fixture()
        const fields = { authorization: `Bearer ${SECRET}`, username: USER, password: SECRET }
        f.stores.text.set("rest/API", fields)
        expect((await f.resolver.resolve("rest", "api")).profile).toEqual(fields)
        const listing = success(await f.service.listCredentialProfiles())
        expect(listing.profiles[0].configured).toEqual({ authorization: true, username: true, password: true })
        expect(listing.profiles[0].revision).toBeUndefined()
        expectFailure(await f.service.createCredentialProfile({
            kind: "rest", id: "other", provider: "text", fields, confirmPlaintext: true,
        }), "invalid_request")
        expect(f.writes).toHaveLength(0)
    })

    test("creates profiles consumed by actual resolver and DB tool factory", async (): Promise<void> => {
        const f = fixture()
        const ssh = { host: "ssh.example.test", username: USER, port: "2200", agent: "fixture-agent", password: SECRET, keyfile: "/fixture/key", keypass: `${SECRET}-key` }
        const db = { connection: " jdbc:postgresql://db.example.test/example ", username: ` ${USER} `, password: ` ${SECRET} ` }
        const rest = { authorization: `Bearer ${SECRET}` }
        const results = [
            await create(f, "ssh", " dev-West ", ssh),
            await create(f, "db", " main_db ", db),
            await create(f, "rest", " api ", rest),
        ]
        expect(results.map((item): string => item.id)).toEqual(["DEV_WEST", "MAIN_DB", "API"])
        expect((await f.resolver.resolve("ssh", " dev-West ")).profile).toEqual(ssh)
        expect((await f.resolver.resolve("db", " main_db ")).profile).toEqual(db)
        expect((await f.resolver.resolve("rest", " api ")).profile).toEqual(rest)
        const listed = await f.service.listCredentialProfiles()
        if (!listed.ok) throw new Error("Profile listing unavailable")
        const list = listed.data
        expect(list.profiles).toHaveLength(3)
        for (const surface of [results, list.profiles.filter((profile): boolean => profile.kind !== "db")]) {
            const text = JSON.stringify(surface)
            expect(text).not.toContain(SECRET)
            expect(text).not.toContain('"fields"')
        }
        expect(list.profiles.find((profile): boolean => profile.kind === "db")?.values).toEqual({
            connection: db.connection, username: db.username, password: db.password,
        })
        expect(results[0].values).toEqual({
            host: ssh.host, username: USER, port: "2200", keyfile: "/fixture/key", agent: "fixture-agent",
        })
        expect(results[1].values).toEqual({ username: db.username })
        expect(results[2].values).toBeUndefined()
        expect(results[0].configured).toEqual({ host: true, username: true, port: true, keyfile: true, agent: true, password: true, keypass: true })
        expect(f.writes[0].expected).toEqual({ status: "missing" })

        const configs: DbConfig[] = []
        const tool = createAutocodeDbSchemasTool({
            credentialResolver: f.resolver,
            clientFactory: async (config): Promise<never> => { configs.push(config); throw new Error(SECRET) },
        })
        const output = await tool.execute({ db_key: " main_db " }, createToolContext())
        expect(configs).toEqual([{
            adapter: "postgres", connection: "postgresql://db.example.test/example",
            dbKey: "main_db", normalizedDbKey: "MAIN_DB", username: USER, password: SECRET,
        }])
        expect(JSON.stringify(output)).not.toContain(SECRET)
        expect(JSON.stringify(output)).not.toContain(USER)

        const queries: string[] = []
        let closed = false
        const workingTool = createAutocodeDbSchemasTool({
            credentialResolver: f.resolver,
            clientFactory: async (config) => {
                configs.push(config)
                return {
                    async query(sql: string): Promise<Record<string, unknown>[]> {
                        queries.push(sql)
                        return [{ schema_name: "fixture_schema" }]
                    },
                    async close(): Promise<void> { closed = true },
                }
            },
        })
        const successOutput = await workingTool.execute({ db_key: " main_db " }, createToolContext())
        expect(configs[1]).toEqual(configs[0])
        expect(queries).toEqual(["SELECT schema_name FROM information_schema.schemata ORDER BY schema_name"])
        expect(closed).toBe(true)
        expect(JSON.parse(successOutput as string)).toEqual(["fixture_schema"])
        expect(JSON.stringify(successOutput)).not.toContain(SECRET)
        expect(JSON.stringify(successOutput)).not.toContain(USER)
    })

    test("displays DB connection values, including embedded credentials, in profile listings", async (): Promise<void> => {
        const f = fixture()
        const connection = `postgres://user:${SECRET}@localhost/example`
        const created = await create(f, "db", "embedded", { connection })
        expect(created.configured.connection).toBe(true)
        expect(JSON.stringify(created)).not.toContain(connection)
        const listing = await f.service.listCredentialProfiles()
        if (!listing.ok) throw new Error("Profile listing unavailable")
        expect(listing.data.profiles[0].configured.connection).toBe(true)
        expect(listing.data.profiles[0].values?.connection).toBe(connection)
    })

    test.each([
        { platform: "win32" as const, provider: "windows" as const },
        { platform: "linux" as const, provider: "linux" as const },
    ])("displays native DB connections without standalone passwords for $provider", async ({ platform, provider }): Promise<void> => {
        const f = fixture(platform, provider, undefined, true)
        const connection = `postgres://user:${SECRET}@localhost/example`
        f.stores[provider].set("db/DATABASE", { connection, password: "standalone-secret" })
        const listing = await f.service.listCredentialProfiles()
        if (!listing.ok) throw new Error("Profile listing unavailable")
        expect(listing.data.profiles[0].values).toEqual({ connection })
        expect(JSON.stringify(listing)).not.toContain("standalone-secret")
    })

    test("REST profiles supply authorization, Basic auth and explicit header override", async (): Promise<void> => {
        const f = fixture()
        await create(f, "rest", "token", { authorization: `Bearer ${SECRET}` })
        await create(f, "rest", "basic", { username: USER, password: SECRET })
        const requests: Headers[] = []
        const cachedBodies: Array<string | Buffer | Uint8Array> = []
        const originalFetch = globalThis.fetch
        const fileSystem = {
            async mkdir(): Promise<undefined> { return undefined },
            async readdir(): Promise<string[]> { return ["2026-08-20_10-30-00_my_job"] },
            async readFile(): Promise<string> { throw Object.assign(new Error("missing"), { code: "ENOENT" }) },
            async stat(): Promise<{ mtimeMs: number }> { throw Object.assign(new Error("missing"), { code: "ENOENT" }) },
            async writeFile(_file: string, data: string | Buffer | Uint8Array): Promise<void> { cachedBodies.push(data) },
            async rename(): Promise<void> {},
            async rm(): Promise<void> {},
        }
        const client = { session: { get: async (): Promise<unknown> => ({ data: { id: "session-1", title: "My Job" } }) } } as unknown as OpencodeClient
        try {
            globalThis.fetch = (async (_input, init): Promise<Response> => {
                requests.push(new Headers(init?.headers))
                return new Response("ok")
            }) as typeof fetch
            const tool = createAutocodeRestTool(client, fileSystem, f.resolver)
            const outputs = [
                await tool.execute({ url: "https://example.test/", method: "GET", rest_key: "token" } as never, createToolContext()),
                await tool.execute({ url: "https://example.test/", method: "GET", rest_key: "basic" } as never, createToolContext()),
                await tool.execute({ url: "https://example.test/", method: "GET", rest_key: "missing", headers: { authorization: "Bearer explicit" } } as never, createToolContext()),
            ]
            expect(requests.map((headers): string | null => headers.get("authorization"))).toEqual([
                `Bearer ${SECRET}`, `Basic ${Buffer.from(`${USER}:${SECRET}`).toString("base64")}`, "Bearer explicit",
            ])
            expect(cachedBodies).toEqual(["ok", "ok", "ok"])
            for (const output of outputs) {
                expect(JSON.parse(output as string)).toMatchObject({ status_code: 200, response_body: "ok" })
                expect(JSON.stringify(output)).not.toContain(SECRET)
                expect(JSON.stringify(output)).not.toContain(USER)
                expect(JSON.stringify(output)).not.toContain(Buffer.from(`${USER}:${SECRET}`).toString("base64"))
            }
            f.reads.length = 0
            const restricted = createAutocodeRestTool(client, fileSystem, f.makeResolver("linux"))
            const denied = await restricted.execute({ url: "https://example.test/", method: "GET", rest_key: "token" } as never, createToolContext())
            expect(JSON.stringify(denied)).toContain("Unable to resolve REST authentication credentials.")
            expect(JSON.stringify(denied)).not.toContain(SECRET)
            expect(f.reads).toEqual([{ provider: "linux", kind: "rest", id: "TOKEN" }])
            expect(requests).toHaveLength(3)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    test("SSH normalized profile reaches connection pool without exposing password in error", async (): Promise<void> => {
        const f = fixture()
        await create(f, "ssh", " dev-West ", { host: "ssh.example.test", port: "2200", username: USER, password: SECRET })
        const configs: SshResolvedConfig[] = []
        const pool = {
            async get(config: SshResolvedConfig): Promise<never> { configs.push(config); throw new Error(SECRET) },
            release(): void {},
        } as unknown as SshConnectionPool
        const tool = createAutocodeSshCommandTool({ credentialResolver: f.resolver, pool })
        const output = await tool.execute({ ssh_key: "dev-West", command: "uptime" }, createToolContext())
        expect(configs).toHaveLength(1)
        expect(configs[0]).toMatchObject({
            host: "ssh.example.test", port: 2200, username: USER,
            connectConfig: { host: "ssh.example.test", port: 2200, username: USER, password: SECRET },
        })
        expect(JSON.stringify(output)).not.toContain(SECRET)
        expect(JSON.stringify(output)).not.toContain(USER)

        const commands: string[] = []
        let released = false
        const client = {
            exec(command: string, callback: (error: Error | undefined, channel: SshChannelLike) => void): void {
                commands.push(command)
                const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter() })
                callback(undefined, channel)
                queueMicrotask((): void => {
                    channel.emit("data", "fixture-output")
                    channel.emit("exit", 0, undefined)
                    channel.emit("close")
                })
            },
        }
        const workingPool = {
            async get(config: SshResolvedConfig) { configs.push(config); return client },
            release(): void { released = true },
        } as unknown as SshConnectionPool
        const workingTool = createAutocodeSshCommandTool({ credentialResolver: f.resolver, pool: workingPool })
        const successOutput = await workingTool.execute({ ssh_key: "dev-West", command: "uptime" }, createToolContext())
        expect(configs[1]).toEqual(configs[0])
        expect(commands).toEqual(["uptime"])
        expect(released).toBe(true)
        expect(JSON.parse(successOutput as string)).toMatchObject({ host: "ssh.example.test", port: 2200, output: "fixture-output" })
        expect(JSON.stringify(successOutput)).not.toContain(SECRET)
        expect(JSON.stringify(successOutput)).not.toContain(USER)
    })

    test("explicit native policy does not fall back to saved plaintext for DB or SSH", async (): Promise<void> => {
        const f = fixture()
        await create(f, "db", "main", { connection: "postgresql://db.example.test/example", username: USER, password: SECRET })
        await create(f, "ssh", "dev", { host: "ssh.example.test", username: USER, password: SECRET })
        f.reads.length = 0
        let dbCalls = 0
        let sshCalls = 0
        const resolver = f.makeResolver("linux")
        const db = createAutocodeDbSchemasTool({
            credentialResolver: resolver,
            clientFactory: async (): Promise<never> => { dbCalls++; throw new Error("Unexpected DB client") },
        })
        const ssh = createAutocodeSshCommandTool({
            credentialResolver: resolver,
            pool: { async get(): Promise<never> { sshCalls++; throw new Error("Unexpected SSH client") } } as unknown as SshConnectionPool,
        })
        const dbOutput = await db.execute({ db_key: "main" }, createToolContext())
        const sshOutput = await ssh.execute({ ssh_key: "dev", command: "uptime" }, createToolContext())
        expect(f.reads).toEqual([
            { provider: "linux", kind: "db", id: "MAIN" },
            { provider: "linux", kind: "ssh", id: "DEV" },
        ])
        expect(dbCalls).toBe(0)
        expect(sshCalls).toBe(0)
        expect(JSON.stringify(dbOutput)).toContain("Credential profile is missing.")
        expect(JSON.stringify(sshOutput)).toContain("SSH credential resolution failed")
        for (const output of [dbOutput, sshOutput]) {
            expect(JSON.stringify(output)).not.toContain(SECRET)
            expect(JSON.stringify(output)).not.toContain(USER)
        }
    })

    test("validates payloads, consent, normalized collisions and unsafe REST modes", async (): Promise<void> => {
        const f = fixture()
        const base = { kind: "rest", id: "api", provider: "text", fields: { authorization: SECRET }, confirmPlaintext: true }
        const getter = Object.defineProperty({}, "authorization", { enumerable: true, get(): never { throw new Error(SECRET) } })
        for (const input of [
            { ...base, fields: getter }, { ...base, fields: { authorization: SECRET, extra: SECRET } },
            { ...base, fields: { authorization: SECRET, username: USER, password: SECRET } },
            { ...base, id: "bad/id" }, { ...base, fields: { username: USER } },
            { ...base, fields: { authorization: "" } }, { ...base, extra: SECRET },
        ]) expectFailure(await f.service.createCredentialProfile(input), "invalid_request")
        const consent = await f.service.createCredentialProfile({ ...base, confirmPlaintext: false })
        expectFailure(consent, "plaintext_confirmation_required")
        if (!consent.ok) expect(consent.error.message).toContain("stored unencrypted")
        expect(f.writes).toHaveLength(0)
        await create(f, "ssh", "dev-west", { host: "ssh.example.test", password: SECRET })
        expectFailure(await f.service.createCredentialProfile({
            kind: "ssh", id: "DEV_WEST", provider: "text", fields: { host: "other", password: SECRET }, confirmPlaintext: true,
        }), "duplicate_profile")
    })

    test("updates keep, set and clear atomically, preserving fields and requiring consent", async (): Promise<void> => {
        const f = fixture()
        await create(f, "ssh", "dev", { host: "ssh.example.test", username: USER, port: "22", password: SECRET })
        const original = success(await f.service.listCredentialProfiles()).profiles[0]
        expect(original.revision).toEqual(expect.any(String))
        const request = updateInput(original, { username: { op: "keep" }, port: { op: "clear" }, password: { op: "set", value: `${SECRET}-new` } })
        expectFailure(await f.service.updateCredentialProfile({ ...request, confirmPlaintext: false }), "plaintext_confirmation_required")
        const updated = success(await f.service.updateCredentialProfile(request))
        expect(updated.configured.port).toBe(false)
        expect(f.stores.text.get("ssh/DEV")).toEqual({ host: "ssh.example.test", username: USER, password: `${SECRET}-new` })
        expect(f.writes[1].expected).toEqual({ status: "found", profile: { host: "ssh.example.test", username: USER, port: "22", password: SECRET } })
        expect(JSON.stringify(updated)).not.toContain(SECRET)
        expectFailure(await f.service.updateCredentialProfile(request), "stale_revision")
        expectFailure(await f.service.updateCredentialProfile(updateInput(updated, { password: { op: "clear" } })), "invalid_request")
        expectFailure(await f.service.updateCredentialProfile(updateInput(updated, { password: { op: "keep", value: SECRET } })), "invalid_request")
        expect(f.writes).toHaveLength(2)
    })

    test("detects profile and provider mode drift before writing", async (): Promise<void> => {
        const f = fixture()
        const summary = await create(f, "rest", "api", { username: USER, password: SECRET })
        f.stores.text.set("rest/API", { authorization: `Bearer ${SECRET}` })
        expectFailure(await f.service.updateCredentialProfile(updateInput(summary, { password: { op: "set", value: "new" } })), "stale_revision")
        f.stores.text.set("rest/API", { username: USER, password: SECRET, authorization: SECRET })
        expectFailure(await f.service.updateCredentialProfile(updateInput(summary, { password: { op: "set", value: "new" } })), "profile_drift")
        f.setPolicy("auto")
        f.stores.text.set("rest/API", { username: USER, password: SECRET })
        expectFailure(await f.service.updateCredentialProfile(updateInput(summary, { password: { op: "set", value: "new" } })), "stale_revision")
        expect(f.writes).toHaveLength(1)
    })

    test("auto selects Linux first, blocks shadowed writes, and reports unavailable fallback", async (): Promise<void> => {
        const f = fixture("linux", "auto")
        f.stores.linux.set("rest/API", { authorization: `Bearer ${SECRET}-native` })
        f.stores.text.set("rest/API", { authorization: `Bearer ${SECRET}-plain` })
        const list = success(await f.service.listCredentialProfiles())
        expect(list.profiles[0]).toMatchObject({ provider: "linux", readOnly: true, unavailable: false })
        expect((await f.resolver.resolve("rest", "api")).provider).toBe("linux")
        expectFailure(await f.service.createCredentialProfile({ kind: "rest", id: "api", provider: "linux", fields: { authorization: SECRET } }), "provider_unavailable")
        expectFailure(await f.service.createCredentialProfile({ kind: "rest", id: "api", provider: "text", fields: { authorization: SECRET }, confirmPlaintext: true }), "duplicate_profile")
        f.stores.linux.clear()
        expect((await f.resolver.resolve("rest", "api")).provider).toBe("text")
        expect(success(await f.service.listCredentialProfiles()).profiles[0].provider).toBe("text")
        const unsupported = fixture("darwin", "linux")
        const unsupportedList = success(await unsupported.service.listCredentialProfiles())
        expect(unsupportedList.providers.find((item): boolean => item.provider === "linux")?.unavailable).toBe(true)
        expectFailure(await unsupported.service.createCredentialProfile({ kind: "rest", id: "api", provider: "text", fields: { authorization: SECRET }, confirmPlaintext: true }), "provider_not_allowed")
        const otherPlatform = fixture("darwin", "auto")
        await create(otherPlatform, "rest", "api", { authorization: SECRET })
        expect((await otherPlatform.resolver.resolve("rest", "api")).provider).toBe("text")
    })

    test("creates, updates and deletes Linux profiles with native guards", async (): Promise<void> => {
        const f = fixture("linux", "linux", undefined, true)
        expect(success(await f.service.listCredentialProfiles()).createDestination).toBe("linux")
        const created = success(await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "linux", fields: { authorization: SECRET },
        }))
        expect(f.stores.linux.get("rest/API")).toEqual({ authorization: SECRET })
        const updated = success(await f.service.updateCredentialProfile({
            kind: "rest", id: "api", provider: "linux", revision: created.revision,
            fields: { authorization: { op: "set", value: `${SECRET}-updated` } },
        }))
        expectFailure(await f.service.updateCredentialProfile({
            kind: "rest", id: "api", provider: "linux", revision: created.revision,
            fields: { authorization: { op: "set", value: "stale" } },
        }), "stale_revision")
        expect(success(await f.service.deleteCredentialProfile({
            kind: "rest", id: "api", provider: "linux", revision: updated.revision, confirm: true,
        }))).toEqual({ deleted: true })
        expect(f.stores.linux.has("rest/API")).toBe(false)
    })

    test("reports uncertain Linux writes without exposing secrets", async (): Promise<void> => {
        const service = createCredentialProfileService({
            platform: "linux",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "linux",
            createProvider: async (): Promise<CredentialProvider> => ({
                enumerate: async (): Promise<string[]> => [],
                read: async () => ({ status: "missing" }),
            }),
            linuxWriter: {
                async write(): Promise<void> { throw new LinuxProfilePartialError() },
                async delete(): Promise<void> { throw new LinuxProfilePartialError() },
            },
        })
        expectFailure(await service.createCredentialProfile({
            kind: "rest", id: "api", provider: "linux", fields: { authorization: SECRET },
        }), "partial_write")
    })

    test("unavailable native inventory blocks plaintext mutation and writer failures stay sanitized", async (): Promise<void> => {
        const empty: CredentialProvider = {
            async enumerate(): Promise<string[]> { return [] },
            async read(): Promise<{ status: "missing" }> { return { status: "missing" } },
        }
        const service = createCredentialProfileService({
            platform: "linux",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "auto",
            createProvider: async (name): Promise<CredentialProvider> => {
                if (name === "linux") throw new Error(SECRET)
                return empty
            },
            writePlaintextAtomic: async (): Promise<void> => { throw new Error("unexpected write") },
        })
        const input = { kind: "rest", id: "api", provider: "text", fields: { authorization: SECRET }, confirmPlaintext: true }
        const list = success(await service.listCredentialProfiles())
        expect(list.providers.find((item): boolean => item.provider === "linux")?.unavailable).toBe(true)
        expectFailure(await service.createCredentialProfile(input), "provider_unavailable")
        const failingWriter = createCredentialProfileService({
            platform: "linux",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "text",
            createProvider: async (): Promise<CredentialProvider> => empty,
            writePlaintextAtomic: async (): Promise<void> => { throw new Error(`${USER} ${SECRET}`) },
        })
        expectFailure(await failingWriter.createCredentialProfile(input), "write_failed")
    })

    test("pins Windows identity and passes full pin to injected writer; identity drift blocks writes", async (): Promise<void> => {
        const f = fixture("win32", "windows")
        const created = success(await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { authorization: `Bearer ${SECRET}` },
        }))
        expect(created.id).toBe("API")
        expect(f.writes).toMatchObject([{ provider: "windows", kind: "rest", id: "API", sid: SID }])
        expect(f.writes[0].pin).toEqual({ sid: SID, authenticationId: AUTHENTICATION_ID })
        expect(f.identities.length).toBeGreaterThanOrEqual(3)
        expect(f.identities.every((value): boolean => value === SID)).toBe(true)
        expect(JSON.stringify(created)).not.toContain(SECRET)
        f.setSid("S-1-5-21-456")
        expectFailure(await f.service.updateCredentialProfile(updateInput(created, { authorization: { op: "set", value: "new" } })), "provider_unavailable")
        expect(f.writes).toHaveLength(1)
    })

    test("Windows update and delete reject raw-byte drift and missing stamps with unchanged decoded fields", async (): Promise<void> => {
        const original = '{"version":1,"kind":"rest","fields":{"authorization":"synthetic"}}'
        const changed = '{ "version": 1, "kind": "rest", "fields": { "authorization": "synthetic" } }'
        let raw = original
        let reads = 0
        let changeAt = 0
        let missingStampAt = 0
        let writes = 0
        const stamps = new WeakMap<object, string>()
        const provider: CredentialProvider = {
            async enumerate(kind): Promise<string[]> { return kind === "rest" ? ["API"] : [] },
            async read(kind, id): Promise<CredentialReadResult> {
                if (kind !== "rest" || id !== "API") return { status: "missing" }
                if (++reads === changeAt) raw = changed
                const result = { status: "found" as const, profile: (JSON.parse(raw) as { fields: Fields }).fields }
                stamps.set(result, createHash("sha256").update(raw).digest("hex").toUpperCase())
                return result
            },
        }
        const service = createCredentialProfileService({
            platform: "win32",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "windows",
            getWindowsIdentity: async (): Promise<WindowsProfilePin> => ({ sid: SID, authenticationId: AUTHENTICATION_ID }),
            createProvider: async (): Promise<CredentialProvider> => provider,
            windowsInventoryComplete: true,
            getWindowsStamp: (result): string | undefined => reads === missingStampAt ? undefined : stamps.get(result),
            writeWindows: async (): Promise<void> => { writes++ },
            deleteWindows: async (): Promise<void> => { writes++ },
        })
        const summary = success(await service.listCredentialProfiles()).profiles[0]
        const request = { kind: "rest", id: "api", provider: "windows", revision: summary.revision, confirm: true,
            fields: { authorization: { op: "set", value: "replacement" } } }
        const deletion = { kind: request.kind, id: request.id, provider: request.provider, revision: request.revision, confirm: true }
        for (const action of [
            (): ReturnType<typeof service.updateCredentialProfile> => service.updateCredentialProfile(request),
            (): ReturnType<typeof service.deleteCredentialProfile> => service.deleteCredentialProfile(deletion),
        ]) {
            changeAt = reads + 2
            expectFailure<unknown>(await action(), "stale_revision")
            raw = original
            changeAt = 0
            for (const offset of [1, 2]) {
                missingStampAt = reads + offset
                expectFailure<unknown>(await action(), "provider_unavailable")
                missingStampAt = 0
            }
        }
        expect(writes).toBe(0)
    })

    test("same-SID session drift blocks writes before dispatch and is detected after dispatch", async (): Promise<void> => {
        for (const providerName of ["windows", "text"] as const) {
            for (const drift of ["before", "after"] as const) {
                let authenticationId = AUTHENTICATION_ID
                let identities = 0
                let writes = 0
                const stored = new Map<string, Fields>()
                const provider: CredentialProvider = {
                    async enumerate(): Promise<string[]> { return [...stored.keys()] },
                    async read(_kind, id) {
                        const profile = stored.get(id)
                        return profile === undefined ? { status: "missing" as const } : { status: "found" as const, profile }
                    },
                }
                const changed = "0000000000000002"
                const service = createCredentialProfileService({
                    platform: "win32",
                    expectedSid: SID,
                    loadPolicy: async (): Promise<CredentialProviderPolicy> =>
                        providerName,
                    getWindowsIdentity: async (): Promise<WindowsProfilePin> => {
                        identities++
                        if (drift === "before" && identities === 2) authenticationId = changed
                        return { sid: SID, authenticationId }
                    },
                    createProvider: async (_name, expectedSid, pin): Promise<CredentialProvider> => {
                        expect(expectedSid).toBe(SID)
                        expect(pin).toEqual({ sid: SID, authenticationId: AUTHENTICATION_ID })
                        expect(Object.isFrozen(pin)).toBe(true)
                        return provider
                    },
                    windowsInventoryComplete: true,
                    writeWindows: async (_kind, id, fields, pin): Promise<void> => {
                        expect(pin).toEqual({ sid: SID, authenticationId: AUTHENTICATION_ID })
                        expect(Object.isFrozen(pin)).toBe(true)
                        writes++
                        stored.set(id, { ...fields })
                        if (drift === "after") authenticationId = changed
                    },
                    writePlaintextAtomic: async (_kind, id, fields, _expected, expectedSid, pin): Promise<void> => {
                        expect(expectedSid).toBe(SID)
                        expect(pin).toEqual({ sid: SID, authenticationId: AUTHENTICATION_ID })
                        expect(Object.isFrozen(pin)).toBe(true)
                        writes++
                        stored.set(id, { ...fields })
                        if (drift === "after") authenticationId = changed
                    },
                })
                const result = await service.createCredentialProfile({
                    kind: "rest", id: "api", provider: providerName,
                    fields: { authorization: "synthetic" }, confirmPlaintext: true,
                })
                expectFailure(result, drift === "after" ? "partial_write" : "provider_unavailable")
                expect(writes).toBe(drift === "before" ? 0 : 1)
                expect(JSON.stringify(result)).not.toContain(AUTHENTICATION_ID)
            }
        }
    })

    test("missing Windows session pin blocks injected providers and writers", async (): Promise<void> => {
        for (const pin of [{ sid: SID }, { sid: SID, authenticationId: "" }] as WindowsProfilePin[]) {
            let calls = 0
            const service = createCredentialProfileService({
                platform: "win32",
                loadPolicy: async (): Promise<CredentialProviderPolicy> => "windows",
                getWindowsIdentity: async (): Promise<WindowsProfilePin> => pin,
                createProvider: async (): Promise<CredentialProvider> => { calls++; throw new Error("unexpected") },
                windowsInventoryComplete: true,
                writeWindows: async (): Promise<void> => { calls++ },
            })
            expectFailure(await service.createCredentialProfile({
                kind: "rest", id: "api", provider: "windows", fields: { authorization: "synthetic" },
            }), "provider_unavailable")
            expect(calls).toBe(0)
        }
    })

    test("unverified Windows inventory blocks both native and plaintext writes", async (): Promise<void> => {
        let writes = 0
        const empty: CredentialProvider = {
            async enumerate(): Promise<string[]> { return [] },
            async read(): Promise<{ status: "missing" }> { return { status: "missing" } },
        }
        const service = createCredentialProfileService({
            platform: "win32",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => "auto",
            getWindowsIdentity: async (): Promise<WindowsProfilePin> => ({ sid: SID, authenticationId: AUTHENTICATION_ID }),
            createProvider: async (): Promise<CredentialProvider> => empty,
            writeWindows: async (): Promise<void> => { writes++ },
            writePlaintextAtomic: async (): Promise<void> => { writes++ },
        })
        const listing = success(await service.listCredentialProfiles())
        expect(listing.providers.find((item): boolean => item.provider === "windows")?.unavailable).toBe(true)
        for (const provider of ["windows", "text"] as const) {
            expectFailure(await service.createCredentialProfile({
                kind: "rest", id: "api", provider, fields: { authorization: SECRET }, confirmPlaintext: true,
            }), "provider_unavailable")
        }
        expect(writes).toBe(0)
    })

    test.skipIf(process.platform !== "win32")("Windows fake transport sends pinned SID and payload over stdin, not argv", async (): Promise<void> => {
        let frame = ""
        const launch: { args?: Parameters<CredentialChildDependencies["spawn"]> } = {}
        class FakeStream extends EventEmitter {
            end(input: Buffer): this {
                frame = input.toString("utf8")
                queueMicrotask((): void => {
                    child.stdin.emit("finish")
                    child.stdout.emit("data", Buffer.from('{"version":1,"status":"ok"}\n'))
                    child.stdout.emit("end")
                    child.stderr.emit("end")
                    child.emit("close", 0, null)
                })
                return this
            }
            destroy(): this { return this }
        }
        const child = Object.assign(new EventEmitter(), {
            stdin: new FakeStream(), stdout: new FakeStream(), stderr: new FakeStream(),
            exitCode: null, signalCode: null,
            kill(): boolean { return true },
            unref(): void {},
        })
        const operation = createWindowsCredentialOperation({
            spawn(...args: Parameters<CredentialChildDependencies["spawn"]>): ChildProcessWithoutNullStreams {
                launch.args = args
                return child as unknown as ChildProcessWithoutNullStreams
            },
            now: (): number => performance.now(),
            setTimer: (callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> => setTimeout(callback, milliseconds),
            clearTimer: (timer: ReturnType<typeof setTimeout>): void => clearTimeout(timer),
        })
        const f = fixture("win32", "windows", async (kind, id, fields, pin): Promise<void> => {
            expect(pin).toEqual({ sid: SID, authenticationId: AUTHENTICATION_ID })
            await operation({
                operation: "write", target: `AutoCode/v1/${kind}/${id}`,
                payload: serializeCredentialEnvelope(kind, fields),
            }, { expectedSid: pin.sid })
        })
        success(await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { username: USER, password: SECRET },
        }))
        expect((await f.resolver.resolve("rest", "api")).profile).toEqual({ username: USER, password: SECRET })
        const request = JSON.parse(frame) as { version: number; operation: string; target: string; payload: string; expectedSid: string }
        expect(request).toMatchObject({ version: 1, operation: "write", target: "AutoCode/v1/rest/API", expectedSid: SID })
        expect(JSON.parse(request.payload)).toEqual({ version: 1, kind: "rest", fields: { username: USER, password: SECRET } })
        expect(launch.args).toBeDefined()
        expect(launch.args?.[2].shell).toBe(false)
        for (const marker of [SECRET, USER, SID, request.payload]) expect(JSON.stringify(launch.args?.[1])).not.toContain(marker)
    })
})

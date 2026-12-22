import { describe, expect, test } from "bun:test"
import type { GuestRequest } from "@openchamber/sdk"
import { normalizeCredentialId } from "../../credentials/lookup.js"
import { createSdkTransport } from "./sdk-transport.js"
import type { DirectoryListing, SettingWrite } from "./transport.js"

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done): void => { resolve = done })
    return { promise, resolve }
}

function settingsResponse(scope: string, revision: string): { status: number; body: string } {
    return { status: 200, body: JSON.stringify({
        scopes: [{
            id: scope, file: "/project/config", scopeRoot: "/project", roles: ["active"],
            values: [], externalDirectory: [], permissionCount: 0, revision, state: "valid",
        }],
        effective: { values: [], externalDirectory: [] },
    }) }
}

describe("directory transport", () => {
    test("validates host directory listings and sends selection through update-rule", async () => {
        const requests: GuestRequest[] = []
        let listing: DirectoryListing = { path: "/external", parent: "/", platform: "linux", directories: ["child"] }
        const settings = { scopes: [{ id: "scope", file: "/project/config", scopeRoot: "/project", roles: ["active"],
            values: [], externalDirectory: [{ index: 2, resource: "/old", effect: "ask" }], permissionCount: 3,
            revision: "r", state: "valid" }], effective: { values: [], externalDirectory: [] } }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                return { status: 200, body: JSON.stringify(request.path === "/directories" ? listing : settings) }
            },
        }, "/project")
        expect(await transport.browseDirectories!("/external")).toEqual({ ok: true, value: listing })
        expect(requests[0]).toEqual({ method: "GET", path: "/directories", query: { directory: "/external" } })
        listing = { path: "relative", parent: "/", platform: "linux", directories: [] }
        expect((await transport.browseDirectories!()).ok).toBe(false)
        listing = { path: "/external", parent: "/", platform: "linux", directories: ["../escape"] }
        expect((await transport.browseDirectories!()).ok).toBe(false)
        await transport.readSettings()
        await transport.writeSetting({ scopeId: "scope", revision: "r", change: {
            kind: "externalDirectory", op: "update", id: "2", resource: "/external/**", effect: "ask",
        } })
        const request = requests.find((item): boolean => item.method === "PATCH")
        expect(JSON.parse(String(request?.body))).toEqual({ directory: "/project", scopeId: "scope", revision: "r",
            patches: [{ op: "update-rule", index: 2, resource: "/external/**", effect: "ask" }] })
    })
    test("validates and maps default metadata independently of effective values", async () => {
        let defaults: unknown = { syncMethod: "auto", memoryDirectory: "relative", credentialsProvider: "auto",
            distroCachePathHint: "Execution home or working directory + synthetic/cache",
            distroExpireByMethod: { copy: 123, otherwise: null } }
        const transport = createSdkTransport({
            serviceRequest: async (): Promise<{ status: number; body: string }> => ({ status: 200, body: JSON.stringify({
                scopes: [{ id: "scope", file: "/project/config", scopeRoot: "/project", roles: ["active"],
                    values: [], externalDirectory: [], permissionCount: 0, revision: "r", state: "valid" }],
                defaults,
                effective: { values: [{ path: ["autocode", "memory", "directory"], value: "inherited",
                    source: { file: "/global/config", path: ["autocode", "memory", "directory"], scopeId: null }, overridden: [] },
                { path: ["autocode", "sandbox", "distro", "cache_path"], value: "configured-cache",
                    source: { file: "/global/config", path: ["autocode", "sandbox", "distro", "cache_path"], scopeId: null }, overridden: [] }],
                    externalDirectory: [] },
            }) }),
        }, "/project")
        const result = await transport.readSettings()
        if (!result.ok) throw new Error("Settings unavailable")
        expect(result.value.scopes[0].settings.memoryDirectory).toMatchObject({
            state: "inherited", effective: "inherited", defaultValue: "relative",
        })
        expect(result.value.scopes[0].settings.distroCachePath).toMatchObject({
            state: "inherited", effective: "configured-cache",
            conditionalCachePathDefault: "Execution home or working directory + synthetic/cache",
        })
        expect(result.value.scopes[0].settings.distroCachePath?.defaultValue).toBeUndefined()
        expect(result.value.scopes[0].settings.distroExpire?.defaultValue).toBeUndefined()
        expect(result.value.scopes[0].settings.distroExpire?.conditionalExpiryDefault).toEqual({ copy: 123, otherwise: null })
        defaults = { memoryDirectory: false }
        expect((await transport.readSettings()).ok).toBe(false)
        defaults = { distroExpireByMethod: { copy: -1, otherwise: null } }
        expect((await transport.readSettings()).ok).toBe(false)
        for (const hint of [null, "", "x\0y", "x".repeat(8193)]) {
            defaults = { distroCachePathHint: hint }
            expect((await transport.readSettings()).ok).toBe(false)
        }
        defaults = undefined
        const legacy = await transport.readSettings()
        expect(legacy.ok && legacy.value.scopes[0].settings.memoryDirectory?.defaultValue).toBeUndefined()
        expect(legacy.ok && legacy.value.scopes[0].settings.distroCachePath?.conditionalCachePathDefault).toBeUndefined()
    })

    test("moves external rules by full permission indices in the selected scope", async () => {
        const requests: GuestRequest[] = []
        const response = { status: 200, body: JSON.stringify({
            scopes: [
                { id: "global", file: "/global/autocode.jsonc", scopeRoot: "/global", roles: ["global"], values: [],
                    externalDirectory: [{ index: 0, resource: "/global/*", effect: "ask" }], permissionCount: 1,
                    revision: "global-r", state: "valid" },
                { id: "project", file: "/project/autocode.jsonc", scopeRoot: "/project", roles: ["active"], values: [],
                    externalDirectory: [
                        { index: 1, resource: "/shared/*", effect: "ask" },
                        { index: 3, resource: "/shared/private/*", effect: "deny" },
                        { index: 5, resource: "/shared/public/*", effect: "allow" },
                    ], permissionCount: 7, revision: "project-r", state: "valid" },
            ],
            effective: { values: [], externalDirectory: [
                { resource: "/global/*", effect: "ask", source: null, overridden: [] },
                { resource: "/shared/*", effect: "ask", source: null, overridden: [] },
                { resource: "/shared/private/*", effect: "deny", source: null, overridden: [] },
            ] },
        }) }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<typeof response> => { requests.push(request); return response },
        }, "/project")
        const loaded = await transport.readSettings()
        if (!loaded.ok) throw new Error("Settings unavailable")
        expect(loaded.value.scopes[1].settings.externalDirectories?.raw?.map((rule): string => rule.id)).toEqual(["1", "3", "5"])
        expect(loaded.value.scopes[1].settings.externalDirectories?.effective?.map((rule): string => rule.resource))
            .toEqual(["/global/*", "/shared/*", "/shared/private/*"])
        expect((await transport.writeSetting({ scopeId: "project", revision: "project-r",
            change: { kind: "externalDirectory", op: "move", id: "1", direction: "up" } })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "project", revision: "stale",
            change: { kind: "externalDirectory", op: "move", id: "3", direction: "up" } })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "project", revision: "project-r",
            change: { kind: "externalDirectory", op: "move", id: "3", direction: "up" } })).ok).toBe(true)
        await transport.readSettings()
        expect((await transport.writeSetting({ scopeId: "project", revision: "project-r",
            change: { kind: "externalDirectory", op: "move", id: "3", direction: "down" } })).ok).toBe(true)
        expect(requests.filter((request): boolean => request.method === "PATCH").map((request) => JSON.parse(String(request.body))))
            .toEqual([
                { directory: "/project", scopeId: "project", revision: "project-r", patches: [
                    { op: "remove-rule", index: 3 },
                    { op: "insert-rule", index: 1, resource: "/shared/private/*", effect: "deny" },
                ] },
                { directory: "/project", scopeId: "project", revision: "project-r", patches: [
                    { op: "remove-rule", index: 3 },
                    { op: "insert-rule", index: 5, resource: "/shared/private/*", effect: "deny" },
                ] },
            ])
        const original = [
            { action: "other", resource: "unrelated-1", effect: "allow", comment: "keep-1" },
            { action: "external_directory", resource: "/shared/*", effect: "ask" },
            { action: "other", resource: "unrelated-2", effect: "deny", comment: "keep-2" },
            { action: "external_directory", resource: "/shared/private/*", effect: "deny" },
            { action: "other", resource: "unrelated-3", effect: "ask", comment: "keep-3" },
            { action: "external_directory", resource: "/shared/public/*", effect: "allow" },
            { action: "other", resource: "unrelated-4", effect: "allow", comment: "keep-4" },
        ]
        const applyMove = (from: number, to: number): typeof original => {
            const result = [...original]
            const [rule] = result.splice(from, 1)
            result.splice(to, 0, rule)
            return result
        }
        expect(applyMove(3, 1).map((rule): string => rule.resource)).toEqual([
            "unrelated-1", "/shared/private/*", "/shared/*", "unrelated-2", "unrelated-3", "/shared/public/*", "unrelated-4",
        ])
        const down = applyMove(3, 5)
        expect(down.map((rule): string => rule.resource)).toEqual([
            "unrelated-1", "/shared/*", "unrelated-2", "unrelated-3", "/shared/public/*", "/shared/private/*", "unrelated-4",
        ])
        expect(down.filter((rule): boolean => rule.action === "other")).toEqual(original.filter((rule): boolean => rule.action === "other"))
    })

    test("maps scope edits to set and remove patches and rejects unresolved selections", async () => {
        const requests: GuestRequest[] = []
        const response = { status: 200, body: JSON.stringify({
            scopes: [{ id: "scope", file: "/project/config", scopeRoot: "/project", roles: ["active"],
                values: [], externalDirectory: [], permissionCount: 0, revision: "revision", state: "valid",
                selectableProviders: ["", "  ", "ready"], invalidPaths: [["autocode", "memory", "directory"]] }],
            effective: { values: [], externalDirectory: [] },
        }) }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<typeof response> => { requests.push(request); return response },
        }, "/project")
        const first = await transport.readSettings()
        expect(first.ok && first.value.scopes[0].settings.memoryDirectory?.state).toBe("invalid")
        expect(first.ok && first.value.scopes[0].selectableProviders).toEqual(["ready"])
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision",
            change: { kind: "scalar", key: "tierSelector", op: "set", value: "" } })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision",
            change: { kind: "scalar", key: "tierSelector", op: "set", value: "  " } })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision",
            change: { kind: "scalar", key: "tierSelector", op: "set", value: "draft" } })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision",
            change: { kind: "tier", map: { kind: "provider", provider: "ready" }, tier: "spy", field: "model", op: "set", value: "open/model" } })).ok).toBe(true)
        await transport.readSettings()
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision",
            change: { kind: "scalar", key: "memoryDirectory", op: "remove" } })).ok).toBe(true)
        const patches = requests.filter((request): boolean => request.method === "PATCH").map((request) => JSON.parse(String(request.body)).patches)
        expect(patches).toEqual([
            [{ op: "set", path: ["autocode", "tiers", "ready", "spy", "model"], value: "open/model" }],
            [{ op: "remove", path: ["autocode", "memory", "directory"] }],
        ])
    })

    test("projects empty sections and restricts provider create and delete patches to the selected scope", async () => {
        const requests: GuestRequest[] = []
        const response = { status: 200, body: JSON.stringify({
            scopes: [
                { id: "global", file: "/global/config", scopeRoot: "/global", roles: ["global"], values: [],
                    externalDirectory: [], permissionCount: 0, revision: "g1", state: "valid",
                    rawProviders: ["inherited"], selectableProviders: ["inherited"] },
                { id: "active", file: "/project/config", scopeRoot: "/project", roles: ["active"], values: [
                    { path: ["autocode", "tier"], value: "empty" },
                ], externalDirectory: [], permissionCount: 0, revision: "a1", state: "valid",
                    rawProviders: ["empty"], selectableProviders: ["inherited"] },
            ],
            effective: { values: [], externalDirectory: [] },
        }) }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<typeof response> => { requests.push(request); return response },
        }, "/project")
        const loaded = await transport.readSettings()
        if (!loaded.ok) throw new Error("Settings unavailable")
        expect(loaded.value.scopes[1].selectableProviders).toEqual(["inherited", "empty"])
        expect(loaded.value.scopes[1].settings.providerTiers?.map((item): string => item.provider)).toContain("empty")
        for (const change of [
            { kind: "provider", op: "create", name: "empty" },
            { kind: "provider", op: "create", name: "cheap" },
            { kind: "provider", op: "delete", name: "inherited" },
        ] as const) expect((await transport.writeSetting({ scopeId: "active", revision: "a1", change })).ok).toBe(false)
        expect(requests.filter((item): boolean => item.method === "PATCH")).toHaveLength(0)
        expect((await transport.writeSetting({ scopeId: "active", revision: "a1",
            change: { kind: "provider", op: "create", name: "new" } })).ok).toBe(true)
        await transport.readSettings()
        expect((await transport.writeSetting({ scopeId: "active", revision: "a1",
            change: { kind: "provider", op: "delete", name: "empty" } })).ok).toBe(true)
        expect(requests.filter((item): boolean => item.method === "PATCH").map((item) => JSON.parse(String(item.body))))
            .toEqual([
                { directory: "/project", scopeId: "active", revision: "a1", patches: [{ op: "create-provider", name: "new" }] },
                { directory: "/project", scopeId: "active", revision: "a1", patches: [{ op: "delete-provider", name: "empty" }] },
            ])
    })

    test("reports a provider deletion revision conflict without retrying", async () => {
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                if (request.method === "PATCH") return { status: 409, body: JSON.stringify({ error: { code: "conflict" } }) }
                return { status: 200, body: JSON.stringify({
                    scopes: [{ id: "active", file: "/project/config", scopeRoot: "/project", roles: ["active"],
                        values: [], externalDirectory: [], permissionCount: 0, revision: "a1", state: "valid", rawProviders: ["empty"] }],
                    effective: { values: [], externalDirectory: [] },
                }) }
            },
        }, "/project")
        await transport.readSettings()
        expect(await transport.writeSetting({ scopeId: "active", revision: "a1",
            change: { kind: "provider", op: "delete", name: "empty" } })).toEqual({ ok: false, issue: { code: "conflict" } })
        expect(requests.filter((item): boolean => item.method === "PATCH")).toHaveLength(1)
    })

    test("sends scalar and direct tier patches without null removals", async () => {
        const requests: GuestRequest[] = []
        const response = { status: 200, body: JSON.stringify({
            scopes: [{ id: "global", file: "/global/autocode.jsonc", scopeRoot: "/global", roles: ["global"],
                values: [], externalDirectory: [], permissionCount: 0, revision: "revision", state: "valid",
                selectableProviders: ["ready"] }],
            effective: { values: [], externalDirectory: [] },
        }) }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<typeof response> => { requests.push(request); return response },
        }, null)
        const changes = [
            { kind: "scalar", key: "syncMethod", op: "set", value: "overlayfs" },
            { kind: "scalar", key: "distroCachePath", op: "set", value: "cache" },
            { kind: "scalar", key: "distroExpire", op: "set", value: 42 },
            { kind: "scalar", key: "memoryDirectory", op: "remove" },
            { kind: "scalar", key: "credentialsProvider", op: "set", value: "text" },
            { kind: "scalar", key: "tierSelector", op: "set", value: "ready" },
            { kind: "tier", map: { kind: "direct" }, tier: "context", field: "variant", op: "remove" },
        ] as const
        for (const change of changes) {
            await transport.readSettings()
            expect((await transport.writeSetting({ scopeId: "global", revision: "revision", change })).ok).toBe(true)
        }
        const patches = requests.filter((request): boolean => request.method === "PATCH").map((request) => JSON.parse(String(request.body)).patches[0])
        expect(patches).toEqual([
            { op: "set", path: ["autocode", "sandbox", "sync_method"], value: "overlayfs" },
            { op: "set", path: ["autocode", "sandbox", "distro", "cache_path"], value: "cache" },
            { op: "set", path: ["autocode", "sandbox", "distro", "expire"], value: 42 },
            { op: "remove", path: ["autocode", "memory", "directory"] },
            { op: "set", path: ["autocode", "credentials", "provider"], value: "text" },
            { op: "set", path: ["autocode", "tier"], value: "ready" },
            { op: "remove", path: ["autocode", "tiers", "context", "variant"] },
        ])
    })

    test("maps nested credential provenance and limits policy writes to global scope", async () => {
        const requests: GuestRequest[] = []
        const path = ["autocode", "credentials", "provider"]
        const source = { file: "/global/autocode.jsonc", path, scopeId: "global" }
        const response = { status: 200, body: JSON.stringify({
            scopes: [
                { id: "global", file: source.file, scopeRoot: "/global", roles: ["global"],
                    values: [{ path, value: "windows" }], externalDirectory: [], permissionCount: 0, revision: "g", state: "valid" },
                { id: "project", file: "/project/autocode.jsonc", scopeRoot: "/project", roles: ["active"],
                    values: [], externalDirectory: [], permissionCount: 0, revision: "p", state: "valid" },
            ],
            effective: { values: [{ path, value: "windows", source, overridden: [] }], externalDirectory: [] },
        }) }
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<typeof response> => { requests.push(request); return response },
        }, "/project")
        const result = await transport.readSettings()
        if (!result.ok) throw new Error("Settings unavailable")
        expect(result.value.scopes[0].settings.credentialsProvider).toMatchObject({
            state: "local", raw: "windows", effective: "windows", sourceOrigin: source,
        })
        expect(result.value.scopes[1].settings.credentialsProvider).toMatchObject({
            state: "inherited", effective: "windows", sourceOrigin: source,
        })
        for (const change of [
            { kind: "scalar", key: "credentialsProvider", op: "set", value: "text" },
            { kind: "scalar", key: "credentialsProvider", op: "remove" },
        ] as const) {
            expect((await transport.writeSetting({ scopeId: "project", revision: "p", change })).ok).toBe(false)
            expect((await transport.writeSetting({ scopeId: "global", revision: "g", change })).ok).toBe(true)
            await transport.readSettings()
        }
        expect(requests.filter((request): boolean => request.method === "PATCH").map((request) => JSON.parse(String(request.body)).patches))
            .toEqual([[{ op: "set", path, value: "text" }], [{ op: "remove", path }]])
    })

    test("distinguishes same-file alternate paths, unattributed defaults, and cleared values", async () => {
        const source = { file: "/project/config", path: ["autocode", "tiers", "named", "cheap", "model"], scopeId: "scope" }
        const cause = { file: "/project/config", path: ["autocode", "tier"], scopeId: "scope" }
        const transport = createSdkTransport({
            serviceRequest: async (): Promise<{ status: number; body: string }> => ({ status: 200, body: JSON.stringify({
                scopes: [{ id: "scope", file: "/project/config", scopeRoot: "/project", roles: ["active"],
                    values: [{ path: ["autocode", "tiers", "cheap", "model"], value: "direct/model" }],
                    externalDirectory: [], permissionCount: 0, revision: "revision", state: "valid" }],
                effective: { values: [
                    { path: ["autocode", "tiers", "cheap", "model"], value: "named/model", source, overridden: [], cause },
                    { path: ["autocode", "tiers", "cheap", "variant"], value: null, source: null, overridden: [], cause },
                    { path: ["autocode", "memory", "directory"], value: "default", source: null, overridden: [] },
                ], externalDirectory: [] },
            }) }),
        }, "/project")
        const result = await transport.readSettings()
        if (!result.ok) throw new Error("Settings unavailable")
        const settings = result.value.scopes[0].settings
        expect(settings.directTiers?.cheap?.model?.state).toBe("overridden")
        expect(settings.directTiers?.cheap?.model?.sourceOrigin).toEqual(source)
        expect(settings.directTiers?.cheap?.variant?.causeOrigin).toEqual(cause)
        expect(settings.memoryDirectory?.state).toBe("unattributed")
        expect("ignoredWrapperLegacy" in result.value).toBe(false)
        expect("legacyTiers" in settings).toBe(false)
    })

    test("projects modern tier fields without legacy-only transport sections", async () => {
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                return { status: 200, body: JSON.stringify({
                    scopes: [{ id: "scope", file: "/project/config", scopeRoot: "/project", roles: ["active"],
                        values: [{ path: ["autocode", "tiers", "spy", "variant"], value: "modern", legacy: "used" },
                            { path: ["autocode", "model", "spy"], value: "legacy/spy", legacy: "used" }],
                        externalDirectory: [], permissionCount: 0, revision: "revision", state: "valid" }],
                    effective: { values: [
                        { path: ["autocode", "tiers", "spy", "model"], value: "named/spy",
                            source: { file: "/global/config", path: ["autocode", "tiers", "ready", "spy", "model"], scopeId: null }, overridden: [] },
                        { path: ["autocode", "tiers", "spy", "variant"], value: "modern",
                            source: { file: "/project/config", path: ["autocode", "tiers", "spy", "variant"], scopeId: "scope" }, overridden: [] },
                    ], externalDirectory: [] },
                    ignoredWrapperLegacy: [{ value: "legacy/wrapper" }],
                }) }
            },
        }, "/project")
        const result = await transport.readSettings()
        if (!result.ok) throw new Error("Settings unavailable")
        const settings = result.value.scopes[0].settings
        expect(settings.directTiers?.spy?.model).toMatchObject({ effective: "named/spy", state: "inherited" })
        expect(settings.directTiers?.spy?.variant).toMatchObject({ raw: "modern", effective: "modern", state: "local" })
        expect("legacyTiers" in settings).toBe(false)
        expect("legacyStatus" in (settings.directTiers?.spy?.variant ?? {})).toBe(false)
        expect("ignoredWrapperLegacy" in result.value).toBe(false)
        const unsupported = { kind: "tier", map: { kind: "legacy" }, tier: "spy", field: "model", op: "set", value: "bad" } as unknown as SettingWrite["change"]
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change: unsupported })).ok).toBe(false)
        expect(requests.filter((request): boolean => request.method === "PATCH")).toEqual([])
    })
    test("reads the requested directory and blocks suspended writes", async () => {
        const requests: GuestRequest[] = []
        const host = {
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                return { status: 503, body: "{}" }
            },
        }
        let active = true
        const first = createSdkTransport(host, "/one", (): boolean => active)
        const second = createSdkTransport(host, "/two", (): boolean => active)
        await first.readSettings()
        await second.readSettings()
        active = false
        const result = await first.writeSetting({
            scopeId: "scope-one", revision: "revision", change: { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" },
        })
        const profile = await first.writeProfile({
            kind: "rest", id: "example", mode: "create", provider: "text", confirmed: true, plaintextConsent: true,
            fields: { username: { op: "set", value: "example-user" } },
        })
        expect(result.ok).toBe(false)
        expect(profile.ok).toBe(false)
        expect(requests).toEqual([
            { method: "GET", path: "/settings", query: { directory: "/one" } },
            { method: "GET", path: "/settings", query: { directory: "/two" } },
        ])
    })

    test("only writes scope IDs returned for that directory", async () => {
        const requests: GuestRequest[] = []
        const host = {
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                const directory = request.query?.directory ?? "/one"
                const scope = directory === "/one" ? "scope-one" : "scope-two"
                return { status: 200, body: JSON.stringify({
                    scopes: [{
                        id: scope, file: `${directory}/config`, scopeRoot: directory, roles: ["active"],
                        values: [], externalDirectory: [], permissionCount: 0, revision: "revision", state: "valid",
                    }],
                    effective: { values: [], externalDirectory: [] },
                }) }
            },
        }
        const first = createSdkTransport(host, "/one")
        const second = createSdkTransport(host, "/two")
        const firstRead = await first.readSettings()
        const secondRead = await second.readSettings()
        expect(firstRead.ok && firstRead.value.activeScopeId).toBe("scope-one")
        expect(secondRead.ok && secondRead.value.activeScopeId).toBe("scope-two")
        const wrong = await second.writeSetting({
            scopeId: "scope-one", revision: "revision", change: { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" },
        })
        expect(wrong.ok).toBe(false)
        expect(requests).toHaveLength(2)
    })

    test("uses global-only service resolution when directory is absent", async () => {
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                return { status: 503, body: "{}" }
            },
        }, null)
        await transport.readSettings()
        expect(requests).toEqual([{ method: "GET", path: "/settings" }])
    })

    test("overlapping reads cannot replace newer scope authorization", async () => {
        const reads: ReturnType<typeof deferred<{ status: number; body: string }>>[] = []
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                if (request.method !== "GET") return Promise.resolve(settingsResponse("new-scope", "new-revision"))
                const read = deferred<{ status: number; body: string }>()
                reads.push(read)
                return read.promise
            },
        }, "/project")
        const older = transport.readSettings()
        const newer = transport.readSettings()
        reads[1].resolve(settingsResponse("new-scope", "new-revision"))
        expect((await newer).ok).toBe(true)
        reads[0].resolve(settingsResponse("old-scope", "old-revision"))
        expect((await older).ok).toBe(false)
        const change = { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" } as const
        expect((await transport.writeSetting({ scopeId: "old-scope", revision: "old-revision", change })).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "new-scope", revision: "new-revision", change })).ok).toBe(true)
        expect(requests.filter((request): boolean => request.method === "PATCH")).toHaveLength(1)
    })

    test("inactive and invalidated reads cannot authorize writes after reactivation", async () => {
        const reads: ReturnType<typeof deferred<{ status: number; body: string }>>[] = []
        const requests: GuestRequest[] = []
        let active = true
        const transport = createSdkTransport({
            serviceRequest: (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                if (request.method !== "GET") return Promise.resolve(settingsResponse("scope", "revision"))
                const read = deferred<{ status: number; body: string }>()
                reads.push(read)
                return read.promise
            },
        }, "/project", (): boolean => active)
        const change = { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" } as const
        const first = transport.readSettings()
        active = false
        reads[0].resolve(settingsResponse("scope", "revision"))
        expect((await first).ok).toBe(false)
        active = true
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change })).ok).toBe(false)

        const second = transport.readSettings()
        active = false
        transport.invalidateSettings()
        active = true
        reads[1].resolve(settingsResponse("scope", "revision"))
        expect((await second).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change })).ok).toBe(false)

        const fresh = transport.readSettings()
        reads[2].resolve(settingsResponse("scope", "revision"))
        expect((await fresh).ok).toBe(true)
        active = false
        transport.invalidateSettings()
        active = true
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change })).ok).toBe(false)
        expect(requests).toHaveLength(3)
    })

    test("a stale response observed while inactive revokes cached authorization", async () => {
        const reads: ReturnType<typeof deferred<{ status: number; body: string }>>[] = []
        const requests: GuestRequest[] = []
        let active = true
        const transport = createSdkTransport({
            serviceRequest: (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                if (request.method !== "GET") return Promise.resolve(settingsResponse("scope", "revision"))
                const read = deferred<{ status: number; body: string }>()
                reads.push(read)
                return read.promise
            },
        }, "/project", (): boolean => active)
        const older = transport.readSettings()
        const newer = transport.readSettings()
        reads[1].resolve(settingsResponse("scope", "revision"))
        expect((await newer).ok).toBe(true)
        active = false
        reads[0].resolve(settingsResponse("old-scope", "old-revision"))
        expect((await older).ok).toBe(false)
        active = true
        const change = { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" } as const
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change })).ok).toBe(false)
        expect(requests).toHaveLength(2)
    })

    test("a read overlapping a write cannot restore old authorization", async () => {
        const write = deferred<{ status: number; body: string }>()
        let readCount = 0
        const transport = createSdkTransport({
            serviceRequest: (request: GuestRequest): Promise<{ status: number; body: string }> => {
                if (request.method === "PATCH") return write.promise
                readCount++
                return Promise.resolve(settingsResponse("scope", "revision"))
            },
        }, "/project")
        expect((await transport.readSettings()).ok).toBe(true)
        const change = { kind: "scalar", key: "memoryDirectory", op: "set", value: "draft" } as const
        const pending = transport.writeSetting({ scopeId: "scope", revision: "revision", change })
        expect((await transport.readSettings()).ok).toBe(false)
        write.resolve(settingsResponse("scope", "new-revision"))
        expect((await pending).ok).toBe(true)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "revision", change })).ok).toBe(false)
        expect(readCount).toBe(1)
    })

    test("a read requested during a write cannot install a late stale cache", async () => {
        const write = deferred<{ status: number; body: string }>()
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: (request: GuestRequest): Promise<{ status: number; body: string }> => {
                requests.push(request)
                return request.method === "PATCH" ? write.promise : Promise.resolve(settingsResponse("scope", "old"))
            },
        }, "/project")
        expect((await transport.readSettings()).ok).toBe(true)
        const change = { kind: "scalar", key: "memoryDirectory", op: "set", value: "new" } as const
        const pending = transport.writeSetting({ scopeId: "scope", revision: "old", change })
        const overlapping = transport.readSettings()
        write.resolve(settingsResponse("scope", "new"))
        expect((await pending).ok).toBe(true)
        expect((await overlapping).ok).toBe(false)
        expect((await transport.writeSetting({ scopeId: "scope", revision: "old", change })).ok).toBe(false)
        expect(requests.filter((request): boolean => request.method === "GET")).toHaveLength(1)
    })
})

describe("credential transport", () => {
    const listing = {
        ok: true, data: {
            truncated: false, policy: "auto", createDestination: "text",
            providers: [
                { provider: "windows", supported: true, readOnly: false, unavailable: false, truncated: false },
                { provider: "linux", supported: true, readOnly: true, unavailable: false, truncated: false },
                { provider: "text", supported: true, readOnly: false, unavailable: false, truncated: false },
            ],
            profiles: [
                { kind: "rest", id: "API", provider: "windows", readOnly: false, unavailable: false, revision: "revision",
                    configured: { authorization: true, username: false, password: false }, secret: "synthetic-hidden" },
                { kind: "ssh", id: "MY_SERVER", provider: "linux", readOnly: true, unavailable: false,
                    configured: { host: true, username: false, port: false, keyfile: true, agent: false, password: false, keypass: false } },
                { kind: "db", id: "DB", provider: "text", readOnly: false, unavailable: false, revision: "db-revision",
                    configured: { connection: true, username: false, password: true } },
            ],
        },
    }

    test("binds profile reads and mutations to the selected scope and directory", async () => {
        const requests: GuestRequest[] = []
        const host = { serviceRequest: async (request: GuestRequest) => {
            requests.push(request)
            return request.method === "GET" ? { status: 200, body: JSON.stringify(listing) }
                : { status: request.method === "POST" ? 201 : 200, body: JSON.stringify({ ok: true, data: { deleted: true } }) }
        } }
        const transport = createSdkTransport(host, "/project", (): boolean => true, "worktree")
        await transport.readProfiles()
        expect(requests[0].query).toEqual({ directory: "/project", scopeId: "worktree" })
        const create = { kind: "rest", id: "new", mode: "create", provider: "text", expectedPolicy: "auto",
            plaintextConsent: true, fields: { authorization: { op: "set", value: "synthetic" } } } as const
        expect((await transport.writeProfile(create)).ok).toBe(true)
        expect(JSON.parse(String(requests[1].body))).toMatchObject({ scopeId: "worktree", directory: "/project" })
        await transport.readProfiles()
        expect((await transport.writeProfile({ kind: "db", id: "DB", mode: "update", provider: "text",
            revision: "db-revision", plaintextConsent: true, fields: { password: { op: "clear" } } })).ok).toBe(true)
        expect(JSON.parse(String(requests[3].body))).toMatchObject({ scopeId: "worktree", directory: "/project" })
        await transport.readProfiles()
        expect((await transport.deleteProfile!({ kind: "db", id: "DB", provider: "text", revision: "db-revision", confirmed: true })).ok).toBe(true)
        expect(JSON.parse(String(requests[5].body))).toMatchObject({ scopeId: "worktree", directory: "/project" })
        const applied = createSdkTransport(host, "/project", (): boolean => true, "$applied")
        await applied.readProfiles()
        expect(requests[6].query).toEqual({ directory: "/project", scopeId: "$applied" })
        expect((await applied.writeProfile(create)).ok).toBe(false)
        expect((await applied.deleteProfile!({ kind: "db", id: "DB", provider: "text", revision: "db-revision", confirmed: true })).ok).toBe(false)
        expect(requests).toHaveLength(7)
    })

    test("does not reuse profile capabilities across scopes", async () => {
        const requests: GuestRequest[] = []
        const host = { serviceRequest: async (request: GuestRequest) => {
            requests.push(request)
            return { status: 200, body: JSON.stringify(listing) }
        } }
        const global = createSdkTransport(host, "/project", (): boolean => true, "global")
        const worktree = createSdkTransport(host, "/project", (): boolean => true, "worktree")
        await global.readProfiles()
        const update = { kind: "db", id: "DB", mode: "update", provider: "text", revision: "db-revision",
            plaintextConsent: true, fields: { password: { op: "clear" } } } as const
        expect((await worktree.writeProfile(update)).ok).toBe(false)
        expect(requests).toHaveLength(1)
    })

    test("maps groups and configured booleans without exposing extra values", async () => {
        const transport = createSdkTransport({
            serviceRequest: async () => ({ status: 200, body: JSON.stringify(listing) }),
        }, null)
        const result = await transport.readProfiles()
        if (!result.ok) throw new Error("Listing unavailable")
        expect(result.value.profiles.map((row) => row.kind)).toEqual(["rest", "ssh", "db"])
        expect(result.value.profiles[0].fields).toEqual({ authorization: true, username: false, password: false })
        expect(result.value.profiles[1].writable).toBe(false)
        expect(result.value.providers?.map((item) => [item.provider, item.supported, item.writable])).toEqual([
            ["windows", true, true], ["linux", true, false], ["text", true, true],
        ])
        expect(JSON.stringify(result.value)).not.toContain("synthetic-hidden")
    })

    test("maps DB display values while discarding unrelated SSH secrets", async () => {
        const data = structuredClone(listing)
        Object.assign(data.data.profiles[1], {
            values: { host: "ssh.example.test", username: "ssh-user", port: "2222", keyfile: "/key", agent: "agent",
                password: "ssh-password-canary", keypass: "ssh-keypass-canary" },
        })
        Object.assign(data.data.profiles[2], {
            values: { connection: "postgres://user:connection-canary@localhost/db", username: "db-user", password: "db-password-canary" },
        })
        const transport = createSdkTransport({
            serviceRequest: async () => ({ status: 200, body: JSON.stringify(data) }),
        }, null)
        const result = await transport.readProfiles()
        if (!result.ok) throw new Error("Listing unavailable")
        expect(result.value.profiles[1].values).toEqual({
            host: "ssh.example.test", username: "ssh-user", port: "2222", keyfile: "/key", agent: "agent",
        })
        expect(result.value.profiles[2].values).toEqual({
            username: "db-user", connection: "postgres://user:connection-canary@localhost/db", password: "db-password-canary",
        })
        for (const secret of ["ssh-password-canary", "ssh-keypass-canary"]) {
            expect(JSON.stringify(result.value)).not.toContain(secret)
        }
    })

    test.each(["windows", "linux"])("discards standalone DB password from %s responses", async (name) => {
        const data = structuredClone(listing)
        Object.assign(data.data.profiles[2], {
            provider: name, values: { connection: "postgres://user:embedded@localhost/db", password: "native-secret" },
        })
        const transport = createSdkTransport({
            serviceRequest: async () => ({ status: 200, body: JSON.stringify(data) }),
        }, null)
        const result = await transport.readProfiles()
        if (!result.ok) throw new Error("Listing unavailable")
        expect(result.value.profiles[2].values).toEqual({ connection: "postgres://user:embedded@localhost/db" })
        expect(JSON.stringify(result.value)).not.toContain("native-secret")
    })

    test("rejects malformed DB display values", async () => {
        const data = structuredClone(listing)
        Object.assign(data.data.profiles[2], { values: { username: 42 } })
        const transport = createSdkTransport({
            serviceRequest: async () => ({ status: 200, body: JSON.stringify(data) }),
        }, null)
        expect((await transport.readProfiles()).ok).toBe(false)
    })

    test.each(["windows", "linux", "text"] as const)(
        "rejects missing or invalid support metadata for %s", async (name) => {
            for (const supported of [undefined, null, "true", 1]) {
                const malformed = structuredClone(listing)
                const entry = malformed.data.providers.find((item): boolean => item.provider === name)
                if (!entry) throw new Error("Synthetic provider unavailable")
                Object.assign(entry, { supported })
                const requests: GuestRequest[] = []
                const transport = createSdkTransport({
                    serviceRequest: async (request: GuestRequest) => {
                        requests.push(request)
                        return { status: 200, body: JSON.stringify(malformed) }
                    },
                }, null)
                expect((await transport.readProfiles()).ok).toBe(false)
                expect((await transport.writeProfile({
                    kind: "rest", id: "new", mode: "create", provider: "text", expectedPolicy: "auto",
                    confirmed: true, plaintextConsent: true, fields: { authorization: { op: "set", value: "synthetic" } },
                })).ok).toBe(false)
                expect(requests).toHaveLength(1)
            }
        },
    )

    test.each(["windows", "linux", "text"] as const)(
        "does not authorize unsupported %s even when reported writable", async (name) => {
            const malformed = structuredClone(listing)
            const entry = malformed.data.providers.find((item): boolean => item.provider === name)
            if (!entry) throw new Error("Synthetic provider unavailable")
            Object.assign(entry, { supported: false, readOnly: false })
            Object.assign(malformed.data, { createDestination: undefined })
            const transport = createSdkTransport({
                serviceRequest: async () => ({ status: 200, body: JSON.stringify(malformed) }),
            }, null)
            const result = await transport.readProfiles()
            if (!result.ok) throw new Error("Listing unavailable")
            expect(result.value.providers?.find((item): boolean => item.provider === name)).toMatchObject({ supported: false, writable: false })
            expect(result.value.profiles.filter((item): boolean => item.provider === name).every((item): boolean => !item.writable)).toBe(true)
        },
    )

    test("uses credential key normalization rules", () => {
        expect(normalizeCredentialId("ssh", " my-server ")).toBe("MY_SERVER")
        expect(normalizeCredentialId("rest", " api_key ")).toBe("API_KEY")
        expect(normalizeCredentialId("db", " db_key ")).toBe("DB_KEY")
        expect(() => normalizeCredentialId("rest", "my-key")).toThrow()
        expect(() => normalizeCredentialId("db", "my-key")).toThrow()
    })

    test("rejects malformed configured status instead of assuming not configured", async () => {
        const malformed = structuredClone(listing)
        Object.assign(malformed.data.profiles[0].configured, { authorization: "synthetic-hidden" })
        const transport = createSdkTransport({
            serviceRequest: async () => ({ status: 200, body: JSON.stringify(malformed) }),
        }, null)
        expect((await transport.readProfiles()).ok).toBe(false)
    })

    test("authorizes revision-checked Linux writes when the service reports a writer", async () => {
        const malformed = structuredClone(listing)
        Object.assign(malformed.data.providers[1], { readOnly: false })
        Object.assign(malformed.data.profiles[1], { readOnly: false, revision: "synthetic-revision" })
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest) => {
                requests.push(request)
                return { status: 200, body: JSON.stringify(request.method === "GET" ? malformed : { ok: true, data: {} }) }
            },
        }, null, (): boolean => true, "global")
        const result = await transport.readProfiles()
        if (!result.ok) throw new Error("Listing unavailable")
        expect(result.value.providers?.find((item) => item.provider === "linux")).toMatchObject({
            writable: true, issues: [],
        })
        expect(result.value.profiles[1]).toMatchObject({ writable: true, issues: [] })
        expect((await transport.writeProfile({
            kind: "ssh", id: "MY_SERVER", mode: "update", provider: "linux", revision: "synthetic-revision",
            confirmed: true, plaintextConsent: false, fields: { host: { op: "set", value: "synthetic-host" } },
        })).ok).toBe(true)
        expect(requests).toHaveLength(2)
    })

    test.each([
        ["partial_write", "partial-write"], ["unknown_write", "unknown-write"], ["rolled_back", "rolled-back"],
    ] as const)("surfaces %s without exposing error details", async (code, issue) => {
        const data = structuredClone(listing)
        Object.assign(data.data.providers[1], { readOnly: false })
        Object.assign(data.data.profiles[1], { readOnly: false, revision: "revision" })
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest) => request.method === "GET"
                ? { status: 200, body: JSON.stringify(data) }
                : { status: 500, body: JSON.stringify({ error: { code, message: "private-canary" } }) },
        }, null, (): boolean => true, "global")
        await transport.readProfiles()
        const result = await transport.writeProfile({
            kind: "ssh", id: "MY_SERVER", mode: "update", provider: "linux", revision: "revision",
            plaintextConsent: false, fields: { host: { op: "set", value: "host" } },
        })
        expect(result).toEqual({ ok: false, issue: { code: issue } })
        expect(JSON.stringify(result)).not.toContain("private-canary")
    })

    test("requires plaintext consent and maps create and revision-checked updates", async () => {
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest) => {
                requests.push(request)
                return request.method === "GET" ? { status: 200, body: JSON.stringify(listing) }
                    : { status: request.method === "POST" ? 201 : 200, body: JSON.stringify({ ok: true, data: {} }) }
            },
        }, null, (): boolean => true, "global")
        await transport.readProfiles()
        const create = { kind: "ssh", id: "my-server", mode: "create", provider: "text", expectedPolicy: "auto",
            plaintextConsent: false, fields: { host: { op: "set", value: "synthetic-host" }, agent: { op: "set", value: "synthetic-agent" } } } as const
        expect((await transport.writeProfile(create)).ok).toBe(false)
        expect(requests).toHaveLength(1)
        expect((await transport.writeProfile({ ...create, plaintextConsent: true, expectedPolicy: "windows" })).ok).toBe(false)
        expect((await transport.writeProfile({ ...create, plaintextConsent: true, provider: "windows" })).ok).toBe(false)
        expect(requests).toHaveLength(1)
        expect((await transport.writeProfile({ ...create, plaintextConsent: true })).ok).toBe(true)
        expect(JSON.parse(String(requests[1].body))).toEqual({
            kind: "ssh", id: "my-server", provider: "text", scopeId: "global", expectedPolicy: "auto", confirmPlaintext: true,
            fields: { host: "synthetic-host", agent: "synthetic-agent" },
        })
        await transport.readProfiles()
        const update = { kind: "rest", id: "API", mode: "update", provider: "windows",
            plaintextConsent: false, revision: "revision", fields: {
                authorization: { op: "clear" }, username: { op: "set", value: "synthetic-user" }, password: { op: "keep" },
            } } as const
        expect((await transport.writeProfile({ ...update, revision: "stale" })).ok).toBe(false)
        expect((await transport.writeProfile(update)).ok).toBe(true)
        expect(JSON.parse(String(requests[3].body))).toEqual({
            kind: "rest", id: "API", provider: "windows", scopeId: "global", revision: "revision", fields: update.fields,
        })
    })

    test("deletes only a confirmed, current profile and invalidates its capability", async () => {
        const requests: GuestRequest[] = []
        const transport = createSdkTransport({
            serviceRequest: async (request: GuestRequest) => {
                requests.push(request)
                return request.method === "GET" ? { status: 200, body: JSON.stringify(listing) }
                    : { status: 200, body: JSON.stringify({ ok: true, data: { deleted: true } }) }
            },
        }, null, (): boolean => true, "global")
        await transport.readProfiles()
        const input = { kind: "db", id: "DB", provider: "text", revision: "db-revision", confirmed: true } as const
        if (!transport.deleteProfile) throw new Error("Delete unavailable")
        expect((await transport.deleteProfile({ ...input, revision: "stale" })).ok).toBe(false)
        expect((await transport.deleteProfile(input)).ok).toBe(true)
        expect(requests[1].method).toBe("DELETE")
        expect(JSON.parse(String(requests[1].body))).toEqual({
            kind: "db", id: "DB", provider: "text", scopeId: "global", revision: "db-revision", confirm: true,
        })
        expect((await transport.deleteProfile(input)).ok).toBe(false)
        expect(requests).toHaveLength(2)
    })
})

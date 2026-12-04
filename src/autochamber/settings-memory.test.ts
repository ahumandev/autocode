import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import type { GuestRequest } from "@openchamber/sdk"
import { basename, join, resolve } from "node:path"
import { parse } from "jsonc-parser"
import type { SettingsSnapshot as ServiceSnapshot } from "./settings"
import type { AutoChamberTransport, ScopeView, SettingWrite } from "./ui/transport"

type MemoryFile = { bytes: Buffer; mode: number; ino: number }

const root = resolve("synthetic-settings-memory")
const globalRoot = join(root, "global")
const worktree = join(root, "project")
const active = join(worktree, "app")
const globalFile = join(globalRoot, "autocode.jsonc")
const projectFile = join(worktree, ".opencode", "autocode.jsonc")
const activeFile = join(active, ".opencode", "autocode.jsonc")
const context = { worktree, directory: active }
const files = new Map<string, MemoryFile>()
const descriptors = new Map<number, string>()
const commits: string[] = []
const requests: { scopeId: string; revision: string; patches: unknown[] }[] = []
let nextDescriptor = 10
let nextInode = 1
const previousConfig = process.env.OPENCODE_CONFIG_DIR
process.env.OPENCODE_CONFIG_DIR = globalRoot

function missing(): never {
    throw Object.assign(new Error("Missing synthetic file"), { code: "ENOENT" })
}

function memoryFile(path: string): MemoryFile {
    return files.get(path) ?? missing()
}

function descriptorFile(descriptor: number): MemoryFile {
    const path = descriptors.get(descriptor)
    if (path === undefined) throw new Error("Unknown synthetic descriptor")
    return memoryFile(path)
}

function stats(file?: MemoryFile): {
    isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean
    dev: number; ino: number; size: number; mode: number; mtimeMs: number; ctimeMs: number
} {
    return {
        isSymbolicLink: (): boolean => false,
        isDirectory: (): boolean => file === undefined,
        isFile: (): boolean => file !== undefined,
        dev: 1, ino: file?.ino ?? 0, size: file?.bytes.length ?? 0,
        mode: file?.mode ?? 0o700, mtimeMs: 1, ctimeMs: 1,
    }
}

mock.module("node:fs", () => ({
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0, O_NONBLOCK: 0 },
    existsSync: (path: string): boolean => files.has(path),
    lstatSync: (path: string): ReturnType<typeof stats> => {
        const file = files.get(path)
        if (!file && (/\.(jsonc?|tmp)$/.test(basename(path)))) return missing()
        return stats(file)
    },
    mkdirSync: (): void => {},
    openSync: (path: string, flags: string | number, mode?: number): number => {
        if (flags === "wx") {
            if (files.has(path)) throw Object.assign(new Error("Synthetic file exists"), { code: "EEXIST" })
            files.set(path, { bytes: Buffer.alloc(0), mode: mode ?? 0o600, ino: nextInode++ })
        } else memoryFile(path)
        const descriptor = nextDescriptor++
        descriptors.set(descriptor, path)
        return descriptor
    },
    fstatSync: (descriptor: number): ReturnType<typeof stats> => stats(descriptorFile(descriptor)),
    fchmodSync: (descriptor: number, mode: number): void => { descriptorFile(descriptor).mode = mode },
    closeSync: (descriptor: number): void => { descriptors.delete(descriptor) },
    readFileSync: (path: string | number, encoding?: string): Buffer | string => {
        const bytes = typeof path === "number" ? descriptorFile(path).bytes : memoryFile(path).bytes
        return encoding ? bytes.toString("utf8") : Buffer.from(bytes)
    },
    writeFileSync: (descriptor: number, contents: string): void => {
        descriptorFile(descriptor).bytes = Buffer.from(contents)
    },
    renameSync: (source: string, destination: string): void => {
        files.set(destination, memoryFile(source))
        files.delete(source)
        commits.push(destination)
    },
    linkSync: (source: string, destination: string): void => {
        if (files.has(destination)) throw Object.assign(new Error("Synthetic file exists"), { code: "EEXIST" })
        files.set(destination, memoryFile(source))
        commits.push(destination)
    },
    unlinkSync: (path: string): void => { if (!files.delete(path)) missing() },
}))

const { readSettings, settingsRevision, settingsScopeId, updateSettings } = await import("./settings")
const { createSdkTransport } = await import("./ui/sdk-transport")

function seed(path: string, raw: string): void {
    files.set(path, { bytes: Buffer.from(raw), mode: 0o600, ino: nextInode++ })
}

function raw(path: string): string {
    return memoryFile(path).bytes.toString("utf8")
}

function document(path: string): Record<string, unknown> {
    return parse(raw(path)) as Record<string, unknown>
}

function transport(): AutoChamberTransport {
    return createSdkTransport({
        async serviceRequest(request: GuestRequest): Promise<{ status: number; body: string }> {
            if (request.path !== "/settings") throw new Error("Unexpected synthetic request")
            let snapshot: ServiceSnapshot
            if (request.method === "GET") {
                snapshot = await readSettings(context)
            } else if (request.method === "PATCH") {
                const body = JSON.parse(String(request.body)) as { directory: string; scopeId: string; revision: string; patches: unknown[] }
                expect(body.directory).toBe(active)
                requests.push({ scopeId: body.scopeId, revision: body.revision, patches: body.patches })
                snapshot = await updateSettings(context, { scopeId: body.scopeId, revision: body.revision, patches: body.patches })
            } else throw new Error("Unexpected synthetic method")
            return { status: 200, body: JSON.stringify(snapshot) }
        },
    }, active)
}

async function scope(client: AutoChamberTransport, file: string): Promise<ScopeView> {
    const result = await client.readSettings()
    if (!result.ok) throw new Error("Synthetic settings read failed")
    const found = result.value.scopes.find((item): boolean => item.id === settingsScopeId(file))
    if (!found?.revision) throw new Error("Synthetic scope revision missing")
    return found
}

async function change(client: AutoChamberTransport, file: string, edit: SettingWrite["change"]): Promise<string> {
    const selected = await scope(client, file)
    if (!selected.revision) throw new Error("Synthetic scope revision missing")
    const result = await client.writeSetting({ scopeId: selected.id, revision: selected.revision, change: edit })
    expect(result.ok).toBe(true)
    return selected.revision
}

describe("settings mutations against in-memory config files", () => {
    beforeEach(() => {
        files.clear()
        descriptors.clear()
        commits.length = 0
        requests.length = 0
        seed(globalFile, '{\n  // synthetic global comment\n  "autocode": { "skills": {}, "memory": { "directory": "global" } },\n  "credentials": { "provider": "auto" }, "other": true\n}\n')
        seed(projectFile, '{\n  // synthetic project comment\n  "autocode": { "memory": { "directory": "project", "unrelated": "keep" } },\n  "other": { "keep": true }\n}\n')
        seed(activeFile, '{ "autocode": { "memory": { "directory": "active" } }, "other": "active" }\n')
    })

    afterAll(() => {
        if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = previousConfig
        mock.restore()
    })

    test("exposes canonical defaults without resolving dynamic sandbox values", async () => {
        const { DEFAULT_CREDENTIAL_PROVIDER, DEFAULT_SKILLS } = await import("../config")
        const { DEFAULT_MEMORY_DIRECTORY } = await import("../utils/memory_directory")
        const { DEFAULT_SANDBOX_CACHE_SUFFIX, DEFAULT_SANDBOX_COPY_EXPIRY_MS, DEFAULT_SANDBOX_SYNC_METHOD,
            defaultSandboxExpiry, sandboxCachePathDefaultHint } = await import("../utils/sandbox_defaults")
        const snapshot = await readSettings(context)
        expect(snapshot.defaults).toEqual({
            syncMethod: DEFAULT_SANDBOX_SYNC_METHOD, memoryDirectory: DEFAULT_MEMORY_DIRECTORY,
            credentialsProvider: DEFAULT_CREDENTIAL_PROVIDER,
            distroCachePathHint: sandboxCachePathDefaultHint(),
            distroExpireByMethod: { copy: DEFAULT_SANDBOX_COPY_EXPIRY_MS, otherwise: defaultSandboxExpiry("reflink") ?? null },
        })
        expect(snapshot.defaults?.distroCachePathHint).toContain(DEFAULT_SANDBOX_CACHE_SUFFIX.join("/"))
        expect(defaultSandboxExpiry("overlayfs")).toBeUndefined()
        const selected = await scope(transport(), activeFile)
        expect(selected.settings.memoryDirectory).toMatchObject({ raw: "active", defaultValue: DEFAULT_MEMORY_DIRECTORY })
        expect(selected.settings.distroCachePath?.state).toBe("unset")
        expect(selected.settings.distroCachePath?.defaultValue).toBeUndefined()
        expect(selected.settings.distroCachePath?.conditionalCachePathDefault).toBe(sandboxCachePathDefaultHint())
        expect(selected.settings.distroExpire?.defaultValue).toBeUndefined()
        seed(globalFile, '{ "autocode": { "skills": {}, "sandbox": { "distro": { "cache_path": "synthetic-cache" } } } }')
        const inherited = await scope(transport(), activeFile)
        expect(inherited.settings.distroCachePath).toMatchObject({
            state: "inherited", effective: "synthetic-cache", conditionalCachePathDefault: sandboxCachePathDefaultHint(),
        })
        seed(globalFile, '{ "autocode": {} }')
        const seeded = await readSettings(context)
        expect(seeded.defaults?.skillsFreeze).toBe(DEFAULT_SKILLS.freeze)
        files.delete(globalFile)
        const missingGlobal = await readSettings(context)
        expect(missingGlobal.defaults?.skillsFreeze).toBe(DEFAULT_SKILLS.freeze)
    })

    test("ignores legacy-only inputs and preserves unknown keys during safe writes", async () => {
        seed(globalFile, '{ "autocode": { "skills": {}, "model": { "cheap": "legacy/global" }, "variant": { "cheap": "old" } } }')
        seed(projectFile, '{ "autocode": { "model": { "spy": "legacy/spy" }, "variant": { "spy": "old" } }, "other": true }')
        seed(activeFile, '{ "autocode": { "variant": { "fast": "old" } } }')
        const before = raw(projectFile)
        const service = await readSettings(context)
        expect(service.scopes.flatMap((item) => item.values)).toEqual([])
        expect(service.effective?.values.some((item) => item.path[1] === "tiers")).toBe(false)
        expect("ignoredWrapperLegacy" in service).toBe(false)
        const selected = await scope(transport(), projectFile)
        expect("legacyTiers" in selected.settings).toBe(false)
        await expect(updateSettings(context, { scopeId: selected.id, revision: selected.revision!,
            patches: [{ op: "set", path: ["autocode", "model", "spy"], value: "bad" }] })).rejects.toMatchObject({ code: "invalid_request" })
        expect(raw(projectFile)).toBe(before)
        expect(commits).toEqual([])
        await change(transport(), projectFile, { kind: "tier", map: { kind: "direct" }, tier: "spy", field: "model", op: "set", value: "modern/spy" })
        expect(document(projectFile)).toEqual({ autocode: { model: { spy: "legacy/spy" }, variant: { spy: "old" },
            tiers: { spy: { model: "modern/spy" } } }, other: true })
    })

    test("preserves layered modern provenance and ignored selection traces with legacy keys", async () => {
        seed(globalFile, JSON.stringify({ autocode: { skills: {}, model: { cheap: "legacy/global" },
            tiers: { cheap: { model: "direct/global" }, ready: { cheap: { model: "named/global" } } } } }))
        seed(projectFile, JSON.stringify({ autocode: { tier: "ready", variant: { cheap: "legacy/project" },
            tiers: { ready: { cheap: { variant: "named-variant" } } } } }))
        seed(activeFile, JSON.stringify({ autocode: { tier: "missing", model: { cheap: "legacy/active" },
            tiers: { cheap: { model: "direct/active" } } } }))
        const { loadAutocodeConfigDetails } = await import("../config")
        const details = await loadAutocodeConfigDetails(context)
        const service = await readSettings(context)
        expect(details.config?.tiers.cheap).toEqual({ model: "direct/active", variant: "named-variant" })
        expect(details.tierResolution?.selectedProvider).toBe("ready")
        expect(details.trace).toContainEqual({ target: ["tier"], action: "ignored",
            origin: { file: activeFile, path: ["autocode", "tier"] } })
        expect(details.trace.some((event) => event.origin?.path[1] === "model" || event.origin?.path[1] === "variant")).toBe(false)
        expect(service.effective?.values.find((item) => item.path.join(".") === "autocode.tiers.cheap.variant")).toMatchObject({
            value: "named-variant", source: { file: projectFile, path: ["autocode", "tiers", "ready", "cheap", "variant"],
                scopeId: settingsScopeId(projectFile) },
        })
        const selected = await scope(transport(), activeFile)
        expect(selected.settings.directTiers?.cheap?.model).toMatchObject({ raw: "direct/active", effective: "direct/active", state: "local" })
        expect(selected.settings.directTiers?.cheap?.variant).toMatchObject({ effective: "named-variant", state: "inherited" })
        expect(selected.settings.tierSelector).toMatchObject({ raw: "missing", effective: "ready", state: "overridden" })
        expect(commits).toEqual([])
    })

    test("projects a global named tier through the SDK into the selected Global view", async () => {
        seed(globalFile, JSON.stringify({ autocode: { skills: {}, tier: "example", tiers: {
            example: { context: { model: "synthetic/model", variant: "synthetic-variant" } },
        } } }))
        seed(projectFile, "{}")
        seed(activeFile, "{}")
        const service = await readSettings(context)
        const global = service.scopes.find((item): boolean => item.id === settingsScopeId(globalFile))
        expect(global?.values).toEqual(expect.arrayContaining([
            { path: ["autocode", "tier"], value: "example" },
            { path: ["autocode", "tiers", "example", "context", "model"], value: "synthetic/model" },
            { path: ["autocode", "tiers", "example", "context", "variant"], value: "synthetic-variant" },
        ]))
        const client = transport()
        const selected = await scope(client, globalFile)
        expect(selected.selectableProviders).toContain("example")
        expect(selected.settings.tierSelector).toMatchObject({ raw: "example", effective: "example" })
        const mapping = selected.settings.providerTiers?.find((item): boolean => item.provider === "example")
        expect(mapping?.tiers.context?.model).toMatchObject({ raw: "synthetic/model", effective: "synthetic/model" })
        expect(mapping?.tiers.context?.variant).toMatchObject({ raw: "synthetic-variant", effective: "synthetic-variant" })
        expect(selected.settings.directTiers?.context?.model?.raw).toBeUndefined()
        expect(selected.settings.directTiers?.context?.model?.effective).toBe("synthetic/model")

        class FakeElement {
            constructor(readonly tag: string = "") {}
            textContent = ""
            children: FakeElement[] = []
            type = ""
            value = ""
            disabled = false
            dataset: Record<string, string> = {}
            attributes = new Map<string, string>()
            listeners = new Map<string, () => void>()
            append(...nodes: FakeElement[]): void { this.children.push(...nodes) }
            replaceChildren(...nodes: FakeElement[]): void { this.children = nodes }
            setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
            getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
            addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener) }
            removeEventListener(name: string): void { this.listeners.delete(name) }
            trigger(name: string): void { this.listeners.get(name)?.() }
            focus(): void {}
            contains(node: FakeElement): boolean { return this === node || this.children.some((child): boolean => child.contains(node)) }
            querySelectorAll(selector: string): FakeElement[] {
                return this.children.flatMap((child): FakeElement[] => [
                    ...((selector === "[data-draft-key]" && child.dataset.draftKey !== undefined)
                        || (selector === "button" && child.tag === "button")
                        || (selector === "input, select" && ["input", "select"].includes(child.tag))
                        || (selector === "input, select, button" && ["input", "select", "button"].includes(child.tag)) ? [child] : []),
                    ...child.querySelectorAll(selector),
                ])
            }
        }
        class FakeInput extends FakeElement {}
        class FakeButton extends FakeElement {}
        class FakeSelect extends FakeElement {
            constructor(tag: string) { super(tag); this.type = "select-one" }
            get options(): FakeElement[] { return this.children }
        }
        const find = (node: FakeElement, matches: (item: FakeElement) => boolean): FakeElement | undefined => {
            if (matches(node)) return node
            for (const child of node.children) {
                const result = find(child, matches)
                if (result) return result
            }
            return undefined
        }
        const globals: Record<string, unknown> = {
            document: { activeElement: null, body: new FakeElement("body"), getElementById: (): null => null,
                createElement: (tag: string): FakeElement => tag === "input" ? new FakeInput(tag)
                    : tag === "select" ? new FakeSelect(tag) : tag === "button" ? new FakeButton(tag) : new FakeElement(tag) },
            window: { addEventListener: (): void => {}, removeEventListener: (): void => {} },
            HTMLInputElement: FakeInput, HTMLSelectElement: FakeSelect, HTMLButtonElement: FakeButton,
        }
        const originals = new Map<string, PropertyDescriptor | undefined>()
        const guestActions = await import("./ui/guest-actions")
        const { mountSettings } = await import("./ui/settings-view")
        const action = spyOn(guestActions, "mountGuestAction").mockImplementation(() => ({
            update(): void {}, dispose(): void {},
        }))
        let view: ReturnType<typeof mountSettings> | undefined
        try {
            for (const [name, value] of Object.entries(globals)) {
                originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
                Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
            }
            const writes: SettingWrite[] = []
            let loaded!: () => void
            const readComplete = new Promise<void>((resolve): void => { loaded = resolve })
            const uiClient: AutoChamberTransport = {
                ...client,
                readSettings: async () => {
                    try { return await client.readSettings() } finally { loaded() }
                },
                writeSetting: async (request) => { writes.push(request); return { ok: false, issue: { code: "failed" } } },
            }
            const root = new FakeElement()
            view = mountSettings(root as unknown as HTMLElement, uiClient)
            await readComplete
            await Promise.resolve()
            await Promise.resolve()
            const scopePicker = find(root, (item): boolean => item.dataset.scopePicker === "true")
            if (!scopePicker) throw new Error("Synthetic scope picker unavailable")
            expect(scopePicker.value).toBe("$applied")
            const control = (key: string): FakeElement | undefined =>
                find(root, (item): boolean => item.dataset.draftKey === `New ${key}`)
            expect(control("Direct tiers context model")?.value).toBe("synthetic/model")
            expect(control("Direct tiers context model")?.disabled).toBe(true)
            scopePicker.value = settingsScopeId(globalFile)
            scopePicker.trigger("change")
            expect(find(root, (item): boolean => item.tag === "label" && item.textContent === "Choose named mapping")).toBeUndefined()
            expect(control("autocode.tier provider")?.value).toBe("example")
            expect(control("Named mapping example tiers context model")?.value).toBe("synthetic/model")
            expect(control("Named mapping example tiers context variant")?.value).toBe("synthetic-variant")
            expect(control("Named mapping example tiers fast model")?.value).toBe("")
            expect(writes).toEqual([])
            expect(requests).toEqual([])
            expect(commits).toEqual([])
        } finally {
            view?.()
            action.mockRestore()
            for (const [name, descriptor] of originals) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor)
                else Reflect.deleteProperty(globalThis, name)
            }
        }
    })

    test("lists config scopes in application order and resolves the highest-precedence value", async () => {
        const missingRoot = join(active, "missing")
        const nestedActive = join(missingRoot, "nested")
        const missingFile = join(missingRoot, ".opencode", "autocode.jsonc")
        const nestedActiveFile = join(nestedActive, ".opencode", "autocode.jsonc")
        seed(activeFile, '{ "autocode": { "memory": { "directory": "intermediate" } } }')
        seed(nestedActiveFile, '{ "autocode": { "memory": { "directory": "highest" } } }')

        const snapshot = await readSettings({ worktree, directory: nestedActive })
        expect(snapshot.scopes.map(({ file, scopeRoot, roles, state }) => ({ file, scopeRoot, roles, state }))).toEqual([
            { file: globalFile, scopeRoot: globalRoot, roles: ["global"], state: "valid" },
            { file: projectFile, scopeRoot: worktree, roles: ["worktree"], state: "valid" },
            { file: activeFile, scopeRoot: active, roles: ["intermediate"], state: "valid" },
            { file: missingFile, scopeRoot: missingRoot, roles: ["intermediate"], state: "missing" },
            { file: nestedActiveFile, scopeRoot: nestedActive, roles: ["active"], state: "valid" },
        ])
        const path = ["autocode", "memory", "directory"]
        expect(snapshot.effective?.values.find((value): boolean => value.path.join(".") === path.join("."))).toMatchObject({
            value: "highest",
            source: { file: nestedActiveFile, path, scopeId: settingsScopeId(nestedActiveFile) },
            overridden: [globalFile, projectFile, activeFile].map((file) => ({ file, path, scopeId: settingsScopeId(file) })),
        })
    })

    test("sets and removes the selected leaf without changing other scopes", async () => {
        const client = transport()
        const globalBefore = raw(globalFile)
        const activeBefore = raw(activeFile)
        const firstRevision = await change(client, projectFile, { kind: "scalar", key: "memoryDirectory", op: "set", value: "updated" })
        expect(requests[0]).toEqual({ scopeId: settingsScopeId(projectFile), revision: firstRevision,
            patches: [{ op: "set", path: ["autocode", "memory", "directory"], value: "updated" }] })
        expect(document(projectFile)).toEqual({ autocode: { memory: { directory: "updated", unrelated: "keep" } }, other: { keep: true } })
        expect(raw(projectFile)).toContain("// synthetic project comment")
        expect(raw(globalFile)).toBe(globalBefore)
        expect(raw(activeFile)).toBe(activeBefore)
        const nextRevision = await change(client, projectFile, { kind: "scalar", key: "memoryDirectory", op: "remove" })
        expect(nextRevision).not.toBe(firstRevision)
        expect(requests[1]).toEqual({ scopeId: settingsScopeId(projectFile), revision: nextRevision,
            patches: [{ op: "remove", path: ["autocode", "memory", "directory"] }] })
        expect(document(projectFile)).toEqual({ autocode: { memory: { unrelated: "keep" } }, other: { keep: true } })
        expect(raw(projectFile)).toContain("// synthetic project comment")
        expect(commits).toEqual([projectFile, projectFile])
        await expect(updateSettings(context, { scopeId: settingsScopeId(projectFile), revision: firstRevision,
            patches: [{ op: "set", path: ["autocode", "memory", "directory"], value: "stale" }] })).rejects.toMatchObject({ code: "conflict" })
        expect(commits).toEqual([projectFile, projectFile])
    })

    test("creates, reloads and deletes an empty named section atomically in one scope", async () => {
        const client = transport()
        const globalBefore = raw(globalFile)
        const activeBefore = raw(activeFile)
        const revision = await change(client, projectFile, { kind: "provider", op: "create", name: "empty" })
        expect(requests[0].patches).toEqual([{ op: "create-provider", name: "empty" }])
        expect(document(projectFile)).toEqual({ autocode: { memory: { directory: "project", unrelated: "keep" },
            tiers: { empty: {} }, tier: "empty" }, other: { keep: true } })
        expect(raw(projectFile)).toContain("// synthetic project comment")
        const reloaded = await scope(client, projectFile)
        expect(reloaded.rawProviders).toContain("empty")
        expect(reloaded.selectableProviders).toContain("empty")
        expect(reloaded.settings.tierSelector?.raw).toBe("empty")
        expect(reloaded.settings.providerTiers?.some((item): boolean => item.provider === "empty")).toBe(true)
        await expect(updateSettings(context, { scopeId: reloaded.id, revision,
            patches: [{ op: "delete-provider", name: "empty" }] })).rejects.toMatchObject({ code: "conflict" })
        await change(client, projectFile, { kind: "provider", op: "delete", name: "empty" })
        expect(document(projectFile)).toEqual({ autocode: { memory: { directory: "project", unrelated: "keep" }, tiers: {} }, other: { keep: true } })
        expect(raw(projectFile)).toContain("// synthetic project comment")
        expect(raw(globalFile)).toBe(globalBefore)
        expect(raw(activeFile)).toBe(activeBefore)
        expect(commits).toEqual([projectFile, projectFile])
    })

    test("rejects unsafe, duplicate and inherited section mutations without editing files", async () => {
        seed(globalFile, '{ "autocode": { "skills": {}, "tiers": { "inherited": { "cheap": { "model": "test/model" } } } } }')
        seed(projectFile, '{ "autocode": { "tier": "other", "tiers": { "existing": {}, "other": {} } }, "keep": true }')
        const selected = await scope(transport(), projectFile)
        const before = raw(projectFile)
        for (const name of ["", "  ", "cheap", "__proto__", "constructor", "prototype", "bad\0name", "existing"]) {
            await expect(updateSettings(context, { scopeId: selected.id, revision: selected.revision!,
                patches: [{ op: "create-provider", name }] })).rejects.toMatchObject({ code: "invalid_request" })
        }
        await expect(updateSettings(context, { scopeId: selected.id, revision: selected.revision!,
            patches: [{ op: "delete-provider", name: "inherited" }] })).rejects.toMatchObject({ code: "invalid_request" })
        expect(raw(projectFile)).toBe(before)
        expect(commits).toEqual([])
        await change(transport(), projectFile, { kind: "provider", op: "delete", name: "existing" })
        expect(document(projectFile)).toEqual({ autocode: { tier: "other", tiers: { other: {} } }, keep: true })
    })

    test("reselects an empty mapping after creating another and reloading through the SDK", async () => {
        const client = transport()
        await change(client, projectFile, { kind: "provider", op: "create", name: "first" })
        await change(client, projectFile, { kind: "provider", op: "create", name: "second" })
        const reloaded = await scope(client, projectFile)
        expect(reloaded.selectableProviders).toEqual(expect.arrayContaining(["first", "second"]))
        expect(reloaded.rawProviders).toEqual(expect.arrayContaining(["first", "second"]))
        expect(reloaded.settings.tierSelector?.raw).toBe("second")
        await change(client, projectFile, { kind: "scalar", key: "tierSelector", op: "set", value: "first" })
        const selected = await scope(client, projectFile)
        expect(selected.settings.tierSelector?.raw).toBe("first")
        expect(selected.settings.providerTiers?.some((item): boolean => item.provider === "first")).toBe(true)
        expect(document(projectFile)).toEqual({ autocode: { memory: { directory: "project", unrelated: "keep" },
            tiers: { first: {}, second: {} }, tier: "first" }, other: { keep: true } })
        expect(requests[2].patches).toEqual([{ op: "set", path: ["autocode", "tier"], value: "first" }])
        expect(raw(projectFile)).toContain("// synthetic project comment")
    })

    test("rejects provider deletion after an external revision change without altering either file", async () => {
        seed(projectFile, '{\n // retain comment\n "autocode": { "tier": "first", "tiers": { "first": {} } }, "keep": true\n}')
        const selected = await scope(transport(), projectFile)
        seed(projectFile, '{\n // external change\n "autocode": { "tier": "first", "tiers": { "first": {}, "second": {} } }, "keep": true\n}')
        const external = raw(projectFile)
        const globalBefore = raw(globalFile)
        await expect(updateSettings(context, { scopeId: selected.id, revision: selected.revision!,
            patches: [{ op: "delete-provider", name: "first" }] })).rejects.toMatchObject({ code: "conflict" })
        expect(raw(projectFile)).toBe(external)
        expect(raw(globalFile)).toBe(globalBefore)
        expect(commits).toEqual([])
    })

    test("deletes only the requested local section while retaining unrelated selectors and JSONC comments", async () => {
        seed(projectFile, '{\n // root comment\n "autocode": { "tier": "other", "tiers": {\n' +
            '  // first mapping\n  "first": { /* nested comment */ "cheap": { "model": "test/model" }, "extra": true },\n' +
            '  "other": { "fast": { "model": "test/other" } }\n }, "unknown": true }, "keep": 7\n}')
        const activeBefore = raw(activeFile)
        await change(transport(), projectFile, { kind: "provider", op: "delete", name: "first" })
        expect(document(projectFile)).toEqual({ autocode: { tier: "other", tiers: {
            other: { fast: { model: "test/other" } },
        }, unknown: true }, keep: 7 })
        for (const comment of ["// root comment", "// first mapping", "/* nested comment */"]) expect(raw(projectFile)).toContain(comment)
        expect(raw(activeFile)).toBe(activeBefore)
        expect(commits).toEqual([projectFile])
    })

    test("writes all seven provider mapping tiers to the selected scope", async () => {
        const client = transport()
        const globalBefore = raw(globalFile)
        const activeBefore = raw(activeFile)
        const tiers = ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"] as const
        for (const tier of tiers) {
            await change(client, projectFile, { kind: "tier", map: { kind: "provider", provider: "example" },
                tier, field: "model", op: "set", value: `synthetic/${tier}` })
        }
        expect(requests.map((request): unknown => ({ scopeId: request.scopeId, patches: request.patches }))).toEqual(tiers.map((tier) => ({
            scopeId: settingsScopeId(projectFile),
            patches: [{ op: "set", path: ["autocode", "tiers", "example", tier, "model"], value: `synthetic/${tier}` }],
        })))
        expect(new Set(requests.map((request): string => request.revision)).size).toBe(7)
        expect(document(projectFile)).toEqual({
            autocode: { memory: { directory: "project", unrelated: "keep" },
                tiers: { example: Object.fromEntries(tiers.map((tier) => [tier, { model: `synthetic/${tier}` }])) } },
            other: { keep: true },
        })
        expect(raw(projectFile)).toContain("// synthetic project comment")
        expect(raw(globalFile)).toBe(globalBefore)
        expect(raw(activeFile)).toBe(activeBefore)
        expect(commits).toEqual(tiers.map((): string => projectFile))
    })

    test("edits credentials.provider only in global config", async () => {
        const client = transport()
        const projectBefore = raw(projectFile)
        const activeBefore = raw(activeFile)
        const local = await scope(client, projectFile)
        if (!local.revision) throw new Error("Synthetic scope revision missing")
        expect((await client.writeSetting({ scopeId: local.id, revision: local.revision,
            change: { kind: "scalar", key: "credentialsProvider", op: "set", value: "auto" } })).ok).toBe(false)
        await expect(updateSettings(context, { scopeId: local.id, revision: local.revision,
            patches: [{ op: "set", path: ["credentials", "provider"], value: "auto" }] })).rejects.toMatchObject({ code: "invalid_request" })
        const revision = await change(client, globalFile, { kind: "scalar", key: "credentialsProvider", op: "set", value: "text" })
        expect(requests).toEqual([{ scopeId: settingsScopeId(globalFile), revision,
            patches: [{ op: "set", path: ["credentials", "provider"], value: "text" }] }])
        expect(document(globalFile)).toEqual({ autocode: { skills: {}, memory: { directory: "global" } },
            credentials: { provider: "text" }, other: true })
        expect(raw(globalFile)).toContain("// synthetic global comment")
        expect(raw(projectFile)).toBe(projectBefore)
        expect(raw(activeFile)).toBe(activeBefore)
        expect(commits).toEqual([globalFile])
    })

    test("moves permissions using full indices in the selected config", async () => {
        seed(projectFile, '{\n // retain rules comment\n "autocode": { "memory": { "directory": "project" } },\n "permissions": [\n' +
            '  { "action": "read", "resource": "other", "effect": "allow", "extra": true },\n' +
            '  { "action": "external_directory", "resource": "first/*", "effect": "ask" },\n' +
            '  { "action": "read", "resource": "middle", "effect": "deny" },\n' +
            '  { "action": "external_directory", "resource": "second/*", "effect": "deny" }\n ], "other": true\n}\n')
        const client = transport()
        const globalBefore = raw(globalFile)
        const activeBefore = raw(activeFile)
        const revision = await change(client, projectFile, { kind: "externalDirectory", op: "move", id: "3", direction: "up" })
        expect(requests).toEqual([{ scopeId: settingsScopeId(projectFile), revision, patches: [
            { op: "remove-rule", index: 3 },
            { op: "insert-rule", index: 1, resource: "second/*", effect: "deny" },
        ] }])
        expect(document(projectFile)).toEqual({
            autocode: { memory: { directory: "project" } },
            permissions: [
                { action: "read", resource: "other", effect: "allow", extra: true },
                { action: "external_directory", resource: "second/*", effect: "deny" },
                { action: "external_directory", resource: "first/*", effect: "ask" },
                { action: "read", resource: "middle", effect: "deny" },
            ],
            other: true,
        })
        expect(raw(projectFile)).toContain("// retain rules comment")
        expect(raw(globalFile)).toBe(globalBefore)
        expect(raw(activeFile)).toBe(activeBefore)
        expect(commits).toEqual([projectFile])
        const refreshed = await scope(client, projectFile)
        expect(refreshed.revision).toBe(settingsRevision(projectFile, memoryFile(projectFile).bytes))
        expect(refreshed.revision).not.toBe(revision)
    })
})

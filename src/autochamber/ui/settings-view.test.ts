import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mountSettings } from "./settings-view.js"
import { clearPrivateProfileInputs, hasPrivateProfileInputs, mountProfiles } from "./profiles-view.js"
import { createDirectoryTransition } from "./directory-transition.js"
import { mountTabs } from "./tabs.js"
import { DEFAULT_SSH_PORT } from "../../utils/ssh_defaults.js"
import { createCombinedRefresh } from "./refresh-all.js"
import * as toastModule from "./toast.js"
import * as guestActions from "./guest-actions.js"
import type { ProfileDraft } from "./drafts.js"
import type { AutoChamberTransport, ScopeView, SettingsSnapshot, UiResult } from "./transport.js"

test("settings label grids align and stack on narrow screens", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
    expect(css).toMatch(/\.setting-controls,\s*\.setting-controls > label\s*\{\s*grid-template-columns: minmax\(15rem, 1\.5fr\) minmax\(0, 1fr\);/)
    expect(css).toMatch(/\.setting-controls > label:only-child\s*\{\s*grid-column: 1 \/ -1;/)
    expect(css).toMatch(/@media \(max-width: 40rem\)\s*\{\s*\.setting-controls,\s*\.setting-controls > label,\s*\.permission-row\s*\{\s*grid-template-columns: minmax\(0, 1fr\);/)
})

class FakeElement {
    constructor(readonly tag: string = "") {}
    textContent = ""
    children: FakeElement[] = []
    type = ""
    disabled = false
    hidden = false
    checked = false
    tabIndex = -1
    value = ""
    placeholder = ""
    min = ""
    max = ""
    step = ""
    title = ""
    className = ""
    id = ""
    dataset: Record<string, string> = {}
    attributes = new Map<string, string>()
    listeners = new Map<string, () => void>()
    parent: FakeElement | undefined
    get parentElement(): FakeElement | undefined { return this.parent }

    append(...children: FakeElement[]): void {
        for (const child of children) child.parent = this
        this.children.push(...children)
    }
    remove(): void {
        if (this.parent) this.parent.children = this.parent.children.filter((child): boolean => child !== this)
        this.parent = undefined
    }
    replaceChildren(...children: FakeElement[]): void {
        const document = globalThis.document as unknown as { activeElement: FakeElement | null; body: FakeElement }
        if (document?.activeElement && this.contains(document.activeElement)) document.activeElement = document.body
        this.children = children
    }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
    getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
    focus(): void { (globalThis.document as unknown as { activeElement: FakeElement }).activeElement = this }
    closest(): null { return null }
    addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener) }
    removeEventListener(name: string): void { this.listeners.delete(name) }
    trigger(name: string, key?: string): void {
        (this.listeners.get(name) as ((event: { key?: string; preventDefault(): void }) => void) | undefined)?.({ key, preventDefault: (): void => {} })
    }
    click(): void { if (!this.disabled) this.trigger("click") }
    querySelectorAll(selector: string): FakeElement[] {
        const result: FakeElement[] = []
        const visit = (node: FakeElement): void => {
            for (const child of node.children) {
                if (selector === "[data-draft-key]" && child.dataset.draftKey !== undefined) result.push(child)
                if (selector === "button" && child.tag === "button") result.push(child)
                if (selector === "input, select" && (child.tag === "input" || child.tag === "select")) result.push(child)
                if (selector === "input, select, button" && ["input", "select", "button"].includes(child.tag)) result.push(child)
                if (selector === 'input[data-autochamber-private], input[type="password"]' && child.tag === "input"
                    && (child.dataset.autochamberPrivate !== undefined || child.type === "password")) result.push(child)
                visit(child)
            }
        }
        visit(this)
        return result
    }
    contains(node: FakeElement): boolean { return this === node || this.children.some((child): boolean => child.contains(node)) }
}

class FakeButton extends FakeElement {}
class FakeInput extends FakeElement {}
class FakeSelect extends FakeElement {
    constructor(tag: string) { super(tag); this.type = "select-one" }
    get options(): FakeElement[] { return this.children }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done): void => { resolve = done })
    return { promise, resolve }
}

async function flushPromises(): Promise<void> {
    for (let index = 0; index < 12; index++) await Promise.resolve()
}

function texts(node: FakeElement): string[] {
    return [node.textContent, ...node.children.flatMap(texts)]
}

function find(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement | undefined {
    if (matches(node)) return node
    for (const child of node.children) {
        const match = find(child, matches)
        if (match) return match
    }
    return undefined
}

function findAll(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement[] {
    return [...(matches(node) ? [node] : []), ...node.children.flatMap((child): FakeElement[] => findAll(child, matches))]
}

function selectSettingsScope(root: FakeElement, id: string): void {
    const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
    if (!picker) throw new Error("Scope picker unavailable")
    picker.value = id
    picker.trigger("change")
}

function selectProfileId(root: FakeElement, kind: "rest" | "ssh" | "db", id: string): void {
    const selector = find(root, (node): boolean => node.attributes.get("aria-label") === "Profile kind")
    const input = find(root, (node): boolean => node.attributes.get("aria-label") === "Profile ID")
    if (!selector || !input) throw new Error("Profile selector unavailable")
    selector.value = kind
    selector.trigger("change")
    input.value = id
    input.trigger("input")
}

describe("settings request invalidation", () => {
    const originals = new Map<string, PropertyDescriptor | undefined>()
    let toastRegion: FakeElement
    let timers: Map<number, { callback: () => void; delay: number }>
    let nextTimer: number
    let actionSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
        toastRegion = new FakeElement("div")
        toastRegion.setAttribute("role", "status")
        toastRegion.setAttribute("aria-live", "polite")
        toastRegion.setAttribute("aria-atomic", "false")
        timers = new Map()
        nextTimer = 0
        const globals: Record<string, unknown> = {
            document: {
                activeElement: null,
                body: new FakeElement("body"),
                getElementById: (id: string): FakeElement | null => id === "toast-region" ? toastRegion : null,
                createElement: (tag: string): FakeElement => tag === "button" ? new FakeButton(tag)
                    : tag === "input" ? new FakeInput(tag) : tag === "select" ? new FakeSelect(tag) : new FakeElement(tag),
                createTextNode: (text: string): FakeElement => {
                    const node = new FakeElement()
                    node.textContent = text
                    return node
                },
            },
            window: { addEventListener: (): void => {}, removeEventListener: (): void => {} },
            setTimeout: (callback: () => void, delay: number): number => {
                const id = ++nextTimer
                timers.set(id, { callback, delay })
                return id
            },
            clearTimeout: (id: number): void => { timers.delete(id) },
            HTMLButtonElement: FakeButton,
            HTMLInputElement: FakeInput,
            HTMLSelectElement: FakeSelect,
        }
        for (const [name, value] of Object.entries(globals)) {
            originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
            Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
        }
        actionSpy = spyOn(guestActions, "mountGuestAction").mockImplementation((root, props) => {
            const control = new FakeButton("button")
            control.textContent = props.label
            control.disabled = Boolean(props.disabled || props.loading)
            control.addEventListener("click", (): void => { if (!control.disabled) props.onPress() })
            ;(root as unknown as FakeElement).append(control)
            let disabled = Boolean(props.disabled)
            let loading = Boolean(props.loading)
            return {
                update(next): void {
                    disabled = next.disabled ?? disabled
                    loading = next.loading ?? loading
                    control.disabled = disabled || loading
                },
                dispose(): void { control.remove() },
            }
        })
    })

    afterEach(() => {
        actionSpy.mockRestore()
        for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor)
            else Reflect.deleteProperty(globalThis, name)
        }
        originals.clear()
    })

    test("ignores a suspended read and refreshes after its completion", async () => {
        const reads: ReturnType<typeof deferred<UiResult<SettingsSnapshot>>>[] = []
        const transport: AutoChamberTransport = {
            readSettings: () => {
                const read = deferred<UiResult<SettingsSnapshot>>()
                reads.push(read)
                return read.promise
            },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const resolved: (string | undefined)[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(),
            (scopeId): void => { resolved.push(scopeId) })

        view.suspend()
        view.resume()
        reads[0].resolve({ ok: true, value: { scopes: [] } })
        await Promise.resolve()
        expect(resolved).toEqual([])
        expect(reads).toHaveLength(2)
        expect(texts(toastRegion)).not.toContain("Settings refreshed")
        reads[1].resolve({ ok: true, value: { scopes: [] } })
        await Promise.resolve()
        expect(resolved).toEqual([undefined])
        expect(texts(toastRegion)).toContain("Settings refreshed")
        view()
    })

    test("ignores a read completed after disposal", async () => {
        const read = deferred<UiResult<SettingsSnapshot>>()
        const transport: AutoChamberTransport = {
            readSettings: () => read.promise,
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const resolved: (string | undefined)[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(),
            (scopeId): void => { resolved.push(scopeId) })
        view()
        read.resolve({ ok: true, value: { scopes: [] } })
        await Promise.resolve()
        expect(resolved).toEqual([])
        expect(root.children).toEqual([])
        expect(toastRegion.children).toEqual([])
    })

    test("announces simultaneous refreshes without stealing focus and expires each toast", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const focus = new FakeButton("button")
        focus.focus()
        const settings = mountSettings(new FakeElement() as unknown as HTMLElement, transport)
        const profiles = mountProfiles(new FakeElement() as unknown as HTMLElement, transport)
        await Promise.resolve()
        expect(toastRegion.attributes.get("role")).toBe("status")
        expect(toastRegion.attributes.get("aria-live")).toBe("polite")
        expect(texts(toastRegion)).toEqual(["", "Settings refreshed", "Profiles refreshed"])
        expect(globalThis.document.activeElement).toBe(focus as unknown as Element)
        const scheduled = [...timers.values()]
        expect(scheduled.map((timer): number => timer.delay)).toEqual([4000, 4000])
        scheduled[0].callback()
        expect(texts(toastRegion)).toEqual(["", "Profiles refreshed"])
        scheduled[1].callback()
        expect(toastRegion.children).toEqual([])
        settings()
        profiles()
    })

    test("one settings refresh reloads both views and remains disabled until profiles finish", async () => {
        const pending = deferred<Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>>()
        const calls: string[] = []
        let profileReads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => { calls.push("settings"); return { ok: true, value: {
                scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} }],
            } } },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => {
                calls.push("profiles")
                return ++profileReads === 1 ? { ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } }
                    : pending.promise
            },
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const settingsRoot = new FakeElement()
        const profilesRoot = new FakeElement()
        const profiles = mountProfiles(profilesRoot as unknown as HTMLElement, transport)
        await profiles.settled()
        const status: string[] = []
        const combined = createCombinedRefresh(() => profiles, () => true, (message): void => { status.push(message) })
        const settings = mountSettings(settingsRoot as unknown as HTMLElement, transport, undefined, undefined, undefined, undefined, undefined, combined)
        await flushPromises()
        calls.length = 0
        expect(findAll(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")).toHaveLength(1)
        expect(actionSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ label: "Refresh", variant: "outline" }))
        expect(findAll(profilesRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")).toHaveLength(0)
        const refresh = find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")
        refresh?.trigger("click")
        await flushPromises()
        expect(calls).toEqual(["settings", "profiles"])
        expect(find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.disabled).toBe(true)
        pending.resolve({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } })
        await flushPromises()
        expect(status).toEqual(["Refreshing profiles.", ""])
        expect(find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.disabled).toBe(false)
        expect(find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")).toBe(refresh)
        settings()
        expect(find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")).toBeUndefined()
        profiles()
    })

    test.each([
        [true, false],
        [false, true],
        [true, true],
    ])("keeps settings failure=%s and profiles failure=%s independently visible", async (settingsFail, profilesFail) => {
        const profileRead = deferred<Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>>()
        let settingsReads = 0
        let profileReads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => ++settingsReads > 1 && settingsFail
                ? { ok: false, issue: { code: "unavailable" } }
                : { ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} }] } },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ++profileReads === 1
                ? { ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } }
                : profileRead.promise,
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const settingsRoot = new FakeElement()
        const profilesRoot = new FakeElement()
        const profileStatus = new FakeElement("p")
        profileStatus.setAttribute("role", "status")
        profileStatus.setAttribute("aria-live", "polite")
        profileStatus.setAttribute("aria-label", "Profiles refresh status")
        const profiles = mountProfiles(profilesRoot as unknown as HTMLElement, transport)
        await profiles.settled()
        const combined = createCombinedRefresh(() => profiles, () => true, (message): void => { profileStatus.textContent = message })
        const settings = mountSettings(settingsRoot as unknown as HTMLElement, transport, undefined, undefined, undefined, undefined, undefined, combined)
        await flushPromises()
        expect(texts(toastRegion)).toContain("Settings refreshed")
        expect(texts(toastRegion)).toContain("Profiles refreshed")
        const settingsStatus = find(settingsRoot, (node): boolean => node.attributes.get("aria-label") === "Settings status")
        if (!settingsStatus) throw new Error("Settings status unavailable")
        expect(settingsStatus.attributes.get("role")).toBe("status")
        expect(settingsStatus.attributes.get("aria-live")).toBe("polite")
        expect(profileStatus.attributes.get("role")).toBe("status")
        expect(profileStatus.attributes.get("aria-live")).toBe("polite")
        expect(profileStatus).not.toBe(settingsStatus)
        const refresh = find(settingsRoot, (node): boolean => node.tag === "button" && node.textContent === "Refresh")
        if (!refresh) throw new Error("Refresh unavailable")
        refresh.trigger("click")
        await flushPromises()
        expect(settingsStatus.textContent).toBe(settingsFail ? "This item is unavailable. Retry refresh before writing." : "")
        expect(profileStatus.textContent).toBe("Refreshing profiles.")
        profileRead.resolve(profilesFail ? { ok: false, issue: { code: "unavailable" } }
            : { ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } })
        await flushPromises()
        expect(settingsReads).toBe(2)
        expect(profileReads).toBe(2)
        expect(settingsStatus.textContent).toBe(settingsFail ? "This item is unavailable. Retry refresh before writing." : "")
        expect(profileStatus.textContent).toBe(profilesFail ? "Profiles could not be refreshed. Check Credentials for details." : "")
        expect(texts(toastRegion).includes("Settings refreshed")).toBe(!settingsFail)
        expect(texts(toastRegion).includes("Profiles refreshed")).toBe(!profilesFail)
        settings()
        profiles()
    })

    test("shows ordered scope candidates and read-only applied values with provenance", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: {
                activeScopeId: "project",
                scopes: [
                    { id: "global", role: "global", source: "/global/autocode.jsonc", scopeState: "valid", writable: true, revision: "g", settings: {} },
                    { id: "middle", role: "intermediate", source: "/project/sub/.opencode/autocode.jsonc", scopeState: "valid", writable: true, revision: "m", settings: {} },
                    { id: "missing", role: "intermediate", source: "/project/sub/deep/.opencode/autocode.jsonc", scopeState: "missing", writable: true, revision: "x", settings: {} },
                    { id: "project", role: "active", roles: ["worktree", "active"], source: "/project/.opencode/autocode.jsonc",
                        scopeState: "valid", writable: true, revision: "p", settings: {
                            distroCachePath: { state: "inherited", effective: "/cache", sourceOrigin: {
                                file: "/global/autocode.jsonc", path: ["autocode", "sandbox", "distro", "cache_path"], scopeId: "global",
                            } },
                            distroExpire: { state: "local", raw: 5, effective: 5 },
                            externalDirectories: { state: "mixed", effective: [
                                { id: "0", resource: "/one/*", effect: "allow", source: "/global/autocode.jsonc" },
                                { id: "1", resource: "/two/*", effect: "deny", source: "/project/.opencode/autocode.jsonc" },
                            ] },
                        } },
                ],
            } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const appliedSignals: boolean[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
            (applied): void => { appliedSignals.push(applied) })
        await Promise.resolve()
        selectSettingsScope(root, "project")
        const picker = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "middle"))
        if (!picker) throw new Error("Scope picker unavailable")
        expect(picker.children.map((item): string => item.value)).toEqual(["", "global", "middle", "missing", "project", "$applied"])
        expect(Object.values(sections).some((section): boolean => find(section, (node): boolean =>
            node.tag === "select" && node.children.some((option): boolean => option.value === "$applied")) !== undefined)).toBe(false)
        expect(texts(root)).toContain("Selected file: /project/.opencode/autocode.jsonc")
        const group = find(sections.settings, (node): boolean => node.tag === "fieldset" && node.children[0]?.textContent === "autocode.sandbox.distro")
        expect(group?.children.filter((node): boolean => node.className === "setting-row")).toHaveLength(2)
        picker.value = "$applied"
        picker.trigger("change")
        expect(appliedSignals).toEqual([true, false, true])
        const candidates = find(root, (node): boolean => node.tag === "ol")
        expect(candidates?.children.map((node): string => node.textContent)).toEqual([
            "/global/autocode.jsonc — applied",
            "/project/sub/.opencode/autocode.jsonc — applied",
            "/project/sub/deep/.opencode/autocode.jsonc — missing; not applied",
            "/project/.opencode/autocode.jsonc — applied",
        ])
        const cache = find(sections.settings, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        expect(cache?.value).toBe("/cache")
        expect(cache?.disabled).toBe(true)
        expect(find(sections.settings, (node): boolean => node.attributes.get("aria-label") === "Clear autocode.sandbox.distro.cache_path")?.disabled).toBe(true)
        expect(texts(sections.settings)).toContain("Source file: /global/autocode.jsonc")
        expect(find(sections.models, (node): boolean => node.dataset.draftKey === "New Direct tiers fast model")?.disabled).toBe(true)
        expect(find(sections.credentials, (node): boolean => node.dataset.draftKey === "New credentials.provider")?.disabled).toBe(true)
        const rules = find(sections.permissions, (node): boolean => node.tag === "ol")
        expect(rules?.children.map((item): string => item.children[0].textContent)).toEqual([
            "/one/* — allow; source: /global/autocode.jsonc",
            "/two/* — deny; source: /project/.opencode/autocode.jsonc",
        ])
        expect(find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Clear effective rule 1")?.disabled).toBe(true)
        view()
    })

    test.each([
        [5, "42", 42], [5, "", ""], [5, "  ", "  "], [5, "2d", "2d"],
        [5, "1e999", "1e999"], ["5", "42", "42"], ["5", "never", "never"],
        [undefined, "42", "42"], [undefined, "", ""],
    ] as const)("edits expiry raw %s as %s without a type selector", async (raw, edit, expected) => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "a", writable: true, revision: "r",
                settings: { distroExpire: { state: raw === undefined ? "unset" : "local", ...(raw === undefined ? {} : { raw, effective: raw }) } },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: false, issue: { code: "conflict" } } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        expect(texts(root)).not.toContain("Expire value type")
        expect(writes).toEqual([])
        const input = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.expire")
        if (!input) throw new Error("Expiry input unavailable")
        expect(input.tag).toBe("input")
        expect(input.value).toBe(raw === undefined ? "" : String(raw))
        input.value = edit
        input.trigger("change")
        await flushPromises()
        expect(writes[0]?.change).toEqual({ kind: "scalar", key: "distroExpire", op: "set", value: expected })
        if (raw !== undefined || edit !== "") expect(drafts.get("a")?.get("New autocode.sandbox.distro.expire")).toBe(edit)
        view()
    })

    test.each(["inherited", "default"] as const)("stores new expiry as text despite numeric %s", async (source) => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "a", writable: true, revision: "r",
                settings: { distroExpire: source === "inherited"
                    ? { state: "inherited", effective: 42 } : { state: "unset", defaultValue: 42 } },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: false, issue: { code: "conflict" } } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const input = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.expire")
        if (!input) throw new Error("Expiry input unavailable")
        expect(input.value).toBe("")
        input.value = "21"
        input.trigger("change")
        await flushPromises()
        expect(writes[0]?.change).toEqual({ kind: "scalar", key: "distroExpire", op: "set", value: "21" })
        view()
    })

    test("places all profile actions immediately below the credential policy", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: "text", effective: "text" } },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown",
                policy: "text", createDestination: "text", providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const actions = new FakeElement("div")
        actions.className = "actions"
        const settings = mountSettings(root as unknown as HTMLElement, transport, undefined, undefined, undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
            undefined, undefined, actions as unknown as HTMLElement)
        const profiles = mountProfiles(new FakeElement() as unknown as HTMLElement, transport, undefined, undefined, undefined, undefined, actions as unknown as HTMLElement)
        await flushPromises()
        selectSettingsScope(root, "a")
        const policy = find(sections.credentials, (node): boolean => node.dataset.draftKey === "New credentials.provider")
        if (!policy) throw new Error("Credential policy unavailable")
        const index = sections.credentials.children.findIndex((child): boolean => child.contains(policy))
        expect(sections.credentials.children[index + 1]).toBe(actions)
        expect(actions.className).toBe("actions")
        expect(actions.children.map((child): string => child.textContent)).toEqual([
            "Create REST profile", "Create SSH profile", "Create DB profile",
        ])
        profiles()
        settings()
    })

    test("blocks profile creation from policy input until the write and refresh complete", async () => {
        const pending = deferred<UiResult<void>>()
        const transitions: boolean[] = []
        const writes: unknown[] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: "auto", effective: "auto" } },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return pending.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, (blocked): void => { transitions.push(blocked) },
            undefined, undefined, sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await flushPromises()
        selectSettingsScope(root, "a")
        const policy = find(sections.credentials, (node): boolean => node.dataset.draftKey === "New credentials.provider")
        if (!policy) throw new Error("Credential policy unavailable")
        policy.value = "text"
        const record = sections.credentials.listeners.get("input") as ((event: { target: FakeElement }) => void) | undefined
        if (!record) throw new Error("Draft listener unavailable")
        record({ target: policy })
        expect(transitions).toEqual([true])
        expect(writes).toHaveLength(0)
        policy.trigger("change")
        expect(writes).toHaveLength(1)
        expect(transitions).not.toContain(false)
        pending.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(transitions.at(-1)).toBe(false)
        view()
    })

    test("shows plaintext policy warning only for the selected plaintext policy", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: "auto", effective: "auto" } },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const warning = find(root, (node): boolean => node.textContent === "Credential policy is editable only in global scope. Plaintext policy may store credentials unencrypted on disk.")
        const policy = find(root, (node): boolean => node.dataset.draftKey === "New credentials.provider")
        if (!warning || !policy) throw new Error("Policy controls unavailable")
        for (const value of ["auto", "windows", "linux", ""]) {
            policy.value = value
            policy.trigger("input")
            expect(warning.hidden).toBe(true)
        }
        policy.value = "text"
        policy.trigger("input")
        expect(warning.hidden).toBe(false)
        view()
    })

    test("updates the plaintext policy warning on settings refresh", async () => {
        let policy: "auto" | "text" = "auto"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: policy, effective: policy } },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const warning = (): FakeElement | undefined => find(root, (node): boolean => node.textContent === "Credential policy is editable only in global scope. Plaintext policy may store credentials unencrypted on disk.")
        expect(warning()?.hidden).toBe(true)
        policy = "text"
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(warning()?.hidden).toBe(false)
        expect(texts(toastRegion)).toContain("Settings refreshed")
        policy = "auto"
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(warning()?.hidden).toBe(true)
        expect(texts(toastRegion)).toContain("Settings refreshed")
        view()
    })

    test.each([
        { supported: ["windows", "text"], included: "windows", excluded: "linux" },
        { supported: ["linux", "text"], included: "linux", excluded: "windows" },
        { supported: ["text"], included: "text", excluded: "linux" },
    ])("filters native policy options using host capability", async ({ supported, included, excluded }) => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: "auto", effective: "auto" } },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const applicable: readonly string[] = supported
        view.setProviderCapabilities((["windows", "linux", "text"] as const).map((provider) => ({
            provider, supported: applicable.includes(provider), writable: false, issues: [],
        })))
        const policy = find(root, (node): boolean => node.dataset.draftKey === "New credentials.provider")
        if (!policy) throw new Error("Policy control unavailable")
        expect(policy.children.some((option): boolean => option.value === included && !option.disabled)).toBe(true)
        expect(policy.children.some((option): boolean => option.value === excluded)).toBe(false)
        view()
    })

    test("keeps an unsupported saved policy visible and disabled without changing it", async () => {
        const writes: unknown[] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                settings: { credentialsProvider: { state: "local", raw: "windows", effective: "windows" } },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        view.setProviderCapabilities([
            { provider: "windows", supported: false, writable: false, issues: [] },
            { provider: "linux", supported: true, writable: false, issues: [] },
            { provider: "text", supported: true, writable: false, issues: [] },
        ])
        const policy = find(root, (node): boolean => node.dataset.draftKey === "New credentials.provider")
        const option = policy?.children.find((child): boolean => child.value === "windows")
        expect(policy?.value).toBe("windows")
        expect(option?.disabled).toBe(true)
        expect(option?.textContent).toBe("windows (unavailable)")
        expect(writes).toEqual([])
        view()
    })

    test.each([undefined, null, "true", false])(
        "does not offer a native option without confirmed support: %s", async (supported) => {
            const writes: unknown[] = []
            const transport: AutoChamberTransport = {
                readSettings: async () => ({ ok: true, value: { scopes: [{
                    id: "a", role: "global", source: "synthetic", writable: true, revision: "r",
                    settings: { credentialsProvider: { state: "local", raw: "windows", effective: "windows" } },
                }] } }),
                writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
                readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
                writeProfile: async () => ({ ok: true, value: undefined }),
            }
            const root = new FakeElement()
            const view = mountSettings(root as unknown as HTMLElement, transport)
            await flushPromises()
            selectSettingsScope(root, "a")
            view.setProviderCapabilities([
                { provider: "windows", supported: supported as boolean | undefined, writable: true, issues: [] },
                { provider: "linux", supported: true, writable: false, issues: [] },
                { provider: "text", supported: true, writable: true, issues: [] },
            ])
            const policy = find(root, (node): boolean => node.dataset.draftKey === "New credentials.provider")
            expect(policy?.value).toBe("windows")
            expect(policy?.children.find((option): boolean => option.value === "windows")?.disabled).toBe(true)
            expect(policy?.children.find((option): boolean => option.value === "linux")?.disabled).toBe(false)
            expect(writes).toEqual([])
            view()
        },
    )

    test("shows supplied defaults without writing or confusing inherited values and applied settings", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "global", source: "a", writable: true, revision: "r", settings: {
                    syncMethod: { state: "inherited", effective: "copy", defaultValue: "auto", source: "global config" },
                    skillsFreeze: { state: "unset", defaultValue: false },
                    memoryDirectory: { state: "inherited", effective: "inherited", defaultValue: "relative-default", source: "global config" },
                    credentialsProvider: { state: "unset", defaultValue: "auto" },
                    distroCachePath: { state: "unset" }, distroExpire: { state: "unset" },
                },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const control = (key: string): FakeElement => {
            const result = find(root, (node): boolean => node.dataset.draftKey === `New ${key}`)
            if (!result) throw new Error("Control unavailable")
            return result
        }
        const sync = control("autocode.sandbox.sync_method")
        expect(sync.value).toBe("")
        expect(sync.children[0].textContent).toBe("Inherited: copy")
        expect(sync.children[0].disabled).toBe(true)
        expect(control("autocode.skills.freeze").children[0].textContent).toBe("Default: false")
        expect(control("credentials.provider").children[0].textContent).toBe("Default: auto")
        expect(control("autocode.memory.directory").placeholder).toBe("Inherited: inherited")
        expect(control("autocode.sandbox.distro.cache_path").placeholder).toBe("")
        expect(control("autocode.sandbox.distro.expire").placeholder).toBe("")
        expect(texts(root)).toContain('Raw in selected scope: unset; Effective: "copy"')
        expect(texts(root)).toContain("State: inherited; Source: global config")
        expect(writes).toEqual([])
        sync.value = "copy"
        sync.trigger("change")
        await flushPromises()
        expect(writes[0]?.change).toEqual({ kind: "scalar", key: "syncMethod", op: "set", value: "copy" })
        const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
        if (!picker) throw new Error("Scope picker unavailable")
        picker.value = "$applied"
        picker.trigger("change")
        expect(control("autocode.sandbox.sync_method").value).toBe("copy")
        expect(control("autocode.sandbox.sync_method").disabled).toBe(true)
        expect(control("autocode.memory.directory").value).toBe("inherited")
        expect(control("autocode.memory.directory").placeholder).toBe("")
        view()
    })

    test("clears an explicitly empty expiry rather than writing a default", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "a", writable: true, revision: "r",
                settings: { distroExpire: { state: "local", raw: "", effective: "" } },
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const clear = find(root, (node): boolean => node.attributes.get("aria-label") === "Clear autocode.sandbox.distro.expire")
        if (!clear) throw new Error("Clear unavailable")
        expect(clear.disabled).toBe(false)
        clear.trigger("click")
        await flushPromises()
        expect(writes[0]?.change).toEqual({ kind: "scalar", key: "distroExpire", op: "remove" })
        view()
    })

    test("shows defaults only for unset and available settings", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {
                    memoryDirectory: { state: "unset", defaultValue: "relative-default" },
                    syncMethod: { state: "unset", defaultValue: "auto" },
                    skillsFreeze: { state: "unavailable", effectiveAvailable: false, defaultValue: false },
                    distroCachePath: { state: "local", raw: "", defaultValue: "ignored" },
                    distroExpire: { state: "unset", conditionalExpiryDefault: { copy: 123, otherwise: null } },
                },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")?.placeholder).toBe("Default: relative-default")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.sync_method")?.children[0].textContent).toBe("Default: auto")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.skills.freeze")?.children[0].textContent).toBe("Choose a value")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")?.placeholder).toBe("")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.expire")?.placeholder)
            .toBe("Default: 123 ms with copy; no expiry otherwise")
        view()
    })

    test("shows the conditional cache hint without writing and prefers inherited or effective values", async () => {
        const hint = "Synthetic execution-dependent cache location"
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [
                { id: "unset", role: "active", source: "a", writable: true, revision: "r",
                    settings: { distroCachePath: { state: "unset", conditionalCachePathDefault: hint } } },
                { id: "inherited", role: "global", source: "b", writable: true, revision: "r",
                    settings: { distroCachePath: { state: "inherited", effective: "inherited-cache", conditionalCachePathDefault: hint } } },
                { id: "effective", role: "global", source: "c", writable: true, revision: "r",
                    settings: { distroCachePath: { state: "unattributed", effective: "effective-cache", conditionalCachePathDefault: hint } } },
                { id: "empty", role: "global", source: "d", writable: true, revision: "r",
                    settings: { distroCachePath: { state: "local", raw: "", conditionalCachePathDefault: hint } } },
                { id: "unavailable", role: "global", source: "e", writable: true, revision: "r",
                    settings: { distroCachePath: { state: "unavailable", effectiveAvailable: false, conditionalCachePathDefault: hint } } },
            ] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "unset")
        const cache = (): FakeElement => {
            const input = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
            if (!input) throw new Error("Cache input unavailable")
            return input
        }
        expect(cache().value).toBe("")
        expect(cache().placeholder).toBe(`Default: ${hint}`)
        for (const [id, expected] of [
            ["inherited", "Inherited: inherited-cache"],
            ["effective", "Effective: effective-cache"],
            ["empty", ""],
            ["unavailable", ""],
            ["$applied", ""],
        ]) {
            const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
            if (!picker) throw new Error("Scope picker unavailable")
            picker.value = id
            picker.trigger("change")
            expect(cache().placeholder).toBe(expected)
        }
        view()
        expect(writes).toEqual([])
        expect(drafts.get("unset")?.get("New autocode.sandbox.distro.cache_path")).toBeUndefined()
    })

    test("retains failed and queued drafts without redirecting writes across scope switches", async () => {
        const write = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "a", scopes: [
                { id: "a", role: "active", source: "a", writable: true, revision: "a1", settings: {} },
                { id: "b", role: "global", source: "b", writable: true, revision: "b1", settings: {} },
            ] } }),
            writeSetting: (request) => { writes.push(request); return write.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await Promise.resolve()
        selectSettingsScope(root, "a")
        const input = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!input) throw new Error("Input unavailable")
        input.value = "draft-a"
        input.trigger("change")
        const cache = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        if (!cache) throw new Error("Cache input unavailable")
        cache.value = "queued-a"
        cache.trigger("change")
        const picker = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "b"))
        if (!picker) throw new Error("Scope picker unavailable")
        expect(picker.disabled).toBe(true)
        picker.value = "b"
        picker.trigger("change")
        write.resolve({ ok: false, issue: { code: "conflict" } })
        await flushPromises()
        expect(writes).toEqual([{ scopeId: "a", revision: "a1", change: {
            kind: "scalar", key: "memoryDirectory", op: "set", value: "draft-a",
        } }])
        expect(drafts.get("a")?.get("New autocode.memory.directory")).toBe("draft-a")
        expect(drafts.get("a")?.get("New autocode.sandbox.distro.cache_path")).toBe("queued-a")
        expect(drafts.get("b")?.has("New autocode.memory.directory")).not.toBe(true)
        expect(texts(root)).toContain("Changes conflict with a newer revision. Refresh before writing again.")
        const back = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "a"))
        if (!back) throw new Error("Scope picker unavailable")
        expect(back.value).toBe("a")
        back.value = "b"
        back.trigger("change")
        const previous = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "a"))
        if (!previous) throw new Error("Scope picker unavailable")
        previous.value = "a"
        previous.trigger("change")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")?.value).toBe("draft-a")
        view()
    })

    test("does not call invalid or unreadable candidates applied when resolution fails", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [
                { id: "g", role: "global", source: "global.jsonc", scopeState: "valid", writable: false, issue: { code: "read-only" }, settings: {} },
                { id: "i", role: "intermediate", source: "invalid.jsonc", scopeState: "invalid", writable: false, issue: { code: "read-only" }, settings: {} },
                { id: "a", role: "active", source: "unreadable.jsonc", scopeState: "unreadable", writable: false, issue: { code: "read-only" }, settings: {} },
            ] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        const picker = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "$applied"))
        if (!picker) throw new Error("Scope picker unavailable")
        picker.value = "$applied"
        picker.trigger("change")
        const list = find(root, (node): boolean => node.tag === "ol")
        expect(list?.children.map((item): string => item.textContent)).toEqual([
            "global.jsonc — detected; resolution may be incomplete",
            "invalid.jsonc — invalid; not applied",
            "unreadable.jsonc — unreadable; not applied",
        ])
        view()
    })

    test("keeps the shared scope picker visible across tabs and ignores stale lifecycle events", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [
                { id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} },
            ] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const page = new FakeElement()
        const header = new FakeElement("header")
        const root = new FakeElement("div")
        const panels = Array.from({ length: 4 }, (): FakeElement => new FakeElement("section"))
        const tabs = Array.from({ length: 4 }, (): FakeButton => new FakeButton("button"))
        const sections = { settings: panels[0], models: panels[1], credentials: panels[2], permissions: panels[3] }
        header.append(root)
        page.append(header, ...panels)
        const signals: boolean[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
            (applied): void => { signals.push(applied) })
        await flushPromises()
        mountTabs(tabs as unknown as HTMLButtonElement[], panels as unknown as HTMLElement[])
        const panel = root.children[0]
        const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
        if (!picker) throw new Error("Scope picker unavailable")
        for (const tab of tabs) {
            tab.trigger("click")
            expect(header.hidden).toBe(false)
            expect(root.contains(picker)).toBe(true)
            expect(panels.some((panel): boolean => panel.contains(picker))).toBe(false)
        }
        view.suspend()
        picker.value = "$applied"
        picker.trigger("change")
        expect(signals).toEqual([true])
        view()
        picker.trigger("change")
        expect(signals).toEqual([true])
        expect(root.children).toEqual([])
        expect(panel.listeners.has("input")).toBe(false)
        expect(panel.listeners.has("change")).toBe(false)
        const remounted = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
            (applied): void => { signals.push(applied) })
        await flushPromises()
        picker.trigger("change")
        expect(signals).toEqual([true, true])
        expect(findAll(root, (node): boolean => node.dataset.scopePicker === "true")).toHaveLength(1)
        remounted()
    })

    test("serializes scalar autosaves, retains other drafts, clears overrides, and preserves failed edits", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "a", scopes: [
                { id: "a", role: "active", source: "a", writable: true, revision, settings: {
                    memoryDirectory: { state: "local", raw: "old", effective: "old" },
                    distroCachePath: { state: "local", raw: "old-cache", effective: "old-cache" },
                } },
                { id: "b", role: "global", source: "b", writable: true, revision: "b1", settings: {} },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (writes.length === 1) return first.promise
                if (writes.length === 2) { revision = "r3"; return { ok: true, value: undefined } }
                return { ok: false, issue: { code: "conflict" } }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await Promise.resolve()
        selectSettingsScope(root, "a")
        const control = (key: string): FakeElement => {
            const found = find(root, (node): boolean => node.dataset.draftKey === `New ${key}`)
            if (!found) throw new Error("Control unavailable")
            return found
        }
        const memory = control("autocode.memory.directory")
        memory.value = "new-memory"
        memory.trigger("change")
        expect(writes).toHaveLength(1)
        const cache = control("autocode.sandbox.distro.cache_path")
        expect(cache.disabled).toBe(false)
        cache.value = "unsaved-cache"
        cache.trigger("change")
        expect(writes).toHaveLength(1)
        revision = "r2"
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes[0]).toMatchObject({ scopeId: "a", revision: "r1", change: { key: "memoryDirectory", op: "set", value: "new-memory" } })
        expect(writes[1]).toMatchObject({ scopeId: "a", revision: "r2", change: { key: "distroCachePath", op: "set", value: "unsaved-cache" } })
        const clear = find(root, (node): boolean => node.attributes.get("aria-label") === "Clear autocode.memory.directory")
        clear?.trigger("click")
        await Promise.resolve()
        expect(writes[2]).toMatchObject({ scopeId: "a", revision: "r3", change: { key: "memoryDirectory", op: "remove" } })
        expect(texts(root)).toContain("Changes conflict with a newer revision. Refresh before writing again.")
        expect(control("autocode.memory.directory").disabled).toBe(true)
        view()
    })

    test("queues distinct pending edits in order, coalesces a field, and waits for each refreshed revision", async () => {
        const first = deferred<UiResult<void>>()
        const refreshed = deferred<UiResult<SettingsSnapshot>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        let reads = 0
        const snapshot = (): SettingsSnapshot => ({ scopes: [{ id: "a", role: "active", source: "a", writable: true, revision, settings: {} }] })
        const transport: AutoChamberTransport = {
            readSettings: () => ++reads === 2 ? refreshed.promise : Promise.resolve({ ok: true, value: snapshot() }),
            writeSetting: (request) => {
                writes.push(request)
                if (writes.length === 1) return first.promise
                revision = `r${writes.length + 1}`
                return Promise.resolve({ ok: true, value: undefined })
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const input = (key: string): FakeElement => {
            const found = find(root, (node): boolean => node.dataset.draftKey === `New ${key}`)
            if (!found) throw new Error("Input unavailable")
            return found
        }
        const memory = input("autocode.memory.directory")
        memory.value = "memory"
        memory.focus()
        memory.trigger("change")
        expect(globalThis.document.activeElement).toBe(input("autocode.memory.directory") as unknown as Element)
        const cache = input("autocode.sandbox.distro.cache_path")
        cache.value = "first"
        cache.trigger("change")
        const freeze = input("autocode.skills.freeze")
        freeze.value = "true"
        freeze.trigger("change")
        cache.value = "latest"
        cache.trigger("change")
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toHaveLength(1)
        revision = "r2"
        refreshed.resolve({ ok: true, value: snapshot() })
        await flushPromises()
        expect(writes).toEqual([
            { scopeId: "a", revision: "r1", change: { kind: "scalar", key: "memoryDirectory", op: "set", value: "memory" } },
            { scopeId: "a", revision: "r2", change: { kind: "scalar", key: "distroCachePath", op: "set", value: "latest" } },
            { scopeId: "a", revision: "r3", change: { kind: "scalar", key: "skillsFreeze", op: "set", value: true } },
        ])
        view()
    })

    test("queues a dirty control before the first write detaches it", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision, settings: {} }] } }),
            writeSetting: (request) => {
                writes.push(request)
                return writes.length === 1 ? first.promise : Promise.resolve({ ok: true, value: undefined })
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        const cache = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        if (!memory || !cache) throw new Error("Inputs unavailable")
        cache.value = "before-blur"
        memory.value = "memory"
        memory.trigger("change")
        revision = "r2"
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes[1]).toMatchObject({ scopeId: "a", revision: "r2", change: { key: "distroCachePath", op: "set", value: "before-blur" } })
        view()
    })

    test("browses host paths, cancels safely, reports errors, and saves platform-specific recursive rules", async () => {
        for (const [platform, rootPath, childPath, expected, selectRoot] of [
            ["linux", "/", "/external", "/external/**", false],
            ["windows", "C:\\", "C:\\external", "C:\\external\\**", false],
            ["linux", "/", "/external", "/**", true],
            ["windows", "C:\\", "C:\\external", "C:\\**", true],
        ] as const) {
            const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
            const browsed: (string | undefined)[] = []
            const transport: AutoChamberTransport = {
                readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r",
                    settings: { externalDirectories: { state: "local", raw: [{ id: "0", resource: "/old", effect: "ask" }] } } }] } }),
                writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
                browseDirectories: async (path) => {
                    browsed.push(path)
                    if (path === "bad") return { ok: false, issue: { code: "unavailable" } }
                    return { ok: true, value: { path: path ?? rootPath, parent: rootPath, platform,
                        directories: path === undefined || path === rootPath ? ["external"] : [] } }
                },
                readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
                writeProfile: async () => ({ ok: true, value: undefined }),
            }
            const root = new FakeElement()
            const view = mountSettings(root as unknown as HTMLElement, transport)
            await flushPromises()
            selectSettingsScope(root, "a")
            const browse = find(root, (node): boolean => node.getAttribute("aria-label") === "Browse directory for rule 1")
            if (!browse) throw new Error("Browse button unavailable")
            browse.click()
            await flushPromises()
            find(root, (node): boolean => node.tag === "button" && node.textContent === "Cancel")?.click()
            expect(writes).toHaveLength(0)
            expect(find(root, (node): boolean => node.tag === "input" && node.value === "/old")).toBeDefined()
            browse.click()
            await flushPromises()
            const path = find(root, (node): boolean => node.tag === "input" && node.value === rootPath)
            if (!path) throw new Error("Directory path unavailable")
            path.value = "bad"
            find(root, (node): boolean => node.tag === "button" && node.textContent === "Open path")?.click()
            await flushPromises()
            expect(texts(root)).toContain("Cannot browse directories: This item is unavailable.")
            expect(find(root, (node): boolean => node.textContent === "Select directory")?.disabled).toBe(true)
            path.value = rootPath
            find(root, (node): boolean => node.tag === "button" && node.textContent === "Open path")?.click()
            await flushPromises()
            if (!selectRoot) {
                find(root, (node): boolean => node.tag === "button" && node.textContent === "external")?.click()
                await flushPromises()
                expect(browsed).toContain(childPath)
            }
            find(root, (node): boolean => node.tag === "button" && node.textContent === "Select directory")?.click()
            await flushPromises()
            expect(writes).toEqual([{ scopeId: "a", revision: "r", change: {
                kind: "externalDirectory", op: "update", id: "0", resource: expected, effect: "ask",
            } }])
            view()
        }
    })

    test("queues permission edits with scope-local rule checks and fresh revisions", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        let rules = [
            { id: "0", resource: "/a", effect: "ask" as const },
            { id: "1", resource: "/b", effect: "ask" as const },
        ]
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision,
                settings: { externalDirectories: { state: "local", raw: rules } } }] } }),
            writeSetting: (request) => {
                writes.push(request)
                if (writes.length === 1) return first.promise
                if (request.change.kind === "externalDirectory" && request.change.op === "update") {
                    const change = request.change
                    rules = rules.map((rule) => rule.id === change.id ? { ...rule, resource: change.resource } : rule)
                }
                revision = `r${writes.length + 1}`
                return Promise.resolve({ ok: true, value: undefined })
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!memory) throw new Error("Memory input unavailable")
        memory.value = "memory"
        memory.trigger("change")
        for (const [oldValue, newValue] of [["/a", "/a-new"], ["/b", "/b-new"]]) {
            const resource = find(root, (node): boolean => node.tag === "input" && node.value === oldValue)
            if (!resource) throw new Error("Rule input unavailable")
            expect(resource.disabled).toBe(false)
            resource.value = newValue
            resource.trigger("change")
        }
        revision = "r2"
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes[1]).toMatchObject({ scopeId: "a", revision: "r2", change: { op: "update", id: "0", resource: "/a-new" } })
        expect(writes[2]).toMatchObject({ scopeId: "a", revision: "r3", change: { op: "update", id: "1", resource: "/b-new" } })
        view()
    })

    test("retains a queued permission draft when refreshed rule order changes", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let rules = [
            { id: "0", resource: "/a", effect: "ask" as const },
            { id: "1", resource: "/b", effect: "ask" as const },
        ]
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r",
                settings: { externalDirectories: { state: "local", raw: rules } } }] } }),
            writeSetting: (request) => { writes.push(request); return first.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!memory) throw new Error("Memory input unavailable")
        memory.value = "memory"
        memory.trigger("change")
        const resource = find(root, (node): boolean => node.tag === "input" && node.value === "/a")
        if (!resource) throw new Error("Rule input unavailable")
        resource.value = "/a-new"
        resource.trigger("change")
        rules = [{ ...rules[1], id: "0" }, { ...rules[0], id: "1" }]
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toHaveLength(1)
        expect(Array.from(drafts.get("a")?.values() ?? [])).toContain("/a-new")
        expect(texts(root)).toContain("Settings changed; queued edits remain unsaved. Refresh and review before writing.")
        view()
    })

    test("retains queued drafts without retrying after suspension", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const drafts = new Map<string, Map<string, string>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} }] } }),
            writeSetting: (request) => { writes.push(request); return first.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!memory) throw new Error("Memory input unavailable")
        memory.value = "memory"
        memory.trigger("change")
        const cache = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        if (!cache) throw new Error("Cache input unavailable")
        cache.value = "queued"
        cache.trigger("change")
        view.suspend()
        view.resume()
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toHaveLength(1)
        expect(drafts.get("a")?.get("New autocode.sandbox.distro.cache_path")).toBe("queued")
        expect(texts(root)).toContain("Some edits remain unsaved drafts. Review and change them to apply.")
        view()
    })

    test("retains all drafts and stops the queue when a write rejects", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const drafts = new Map<string, Map<string, string>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} }] } }),
            writeSetting: (request) => { writes.push(request); return Promise.reject(new Error("Synthetic failure")) },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!memory) throw new Error("Memory input unavailable")
        memory.value = "memory"
        memory.trigger("change")
        const cache = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        if (!cache) throw new Error("Cache input unavailable")
        cache.value = "queued"
        cache.trigger("change")
        await flushPromises()
        expect(writes).toHaveLength(1)
        expect(drafts.get("a")?.get("New autocode.memory.directory")).toBe("memory")
        expect(drafts.get("a")?.get("New autocode.sandbox.distro.cache_path")).toBe("queued")
        expect(texts(root)).toContain("Settings operation failed. Refresh before writing again.")
        expect(texts(root)).toContain("Some edits remain unsaved drafts. Review and change them to apply.")
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(writes).toHaveLength(1)
        view()
    })

    test("keeps newer drafts when an earlier write to the same field succeeds", async () => {
        const first = deferred<UiResult<void>>()
        const second = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const drafts = new Map<string, Map<string, string>>()
        let revision = "r1"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision, settings: {} }] } }),
            writeSetting: (request) => {
                writes.push(request)
                return writes.length === 1 ? first.promise : writes.length === 2 ? second.promise : Promise.resolve({ ok: true, value: undefined })
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        const change = (value: string): void => {
            const input = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
            if (!input) throw new Error("Memory input unavailable")
            input.value = value
            input.trigger("change")
        }
        change("first")
        change("second")
        revision = "r2"
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes[1]).toMatchObject({ scopeId: "a", revision: "r2", change: { value: "second" } })
        expect(drafts.get("a")?.get("New autocode.memory.directory")).toBe("second")
        change("third")
        revision = "r3"
        second.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes[2]).toMatchObject({ scopeId: "a", revision: "r3", change: { value: "third" } })
        view()
    })

    test("does not apply an earlier queued value after a newer invalid edit", async () => {
        const first = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const drafts = new Map<string, Map<string, string>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision: "r", settings: {} }] } }),
            writeSetting: (request) => { writes.push(request); return first.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        selectSettingsScope(root, "a")
        const cache = find(root, (node): boolean => node.dataset.draftKey === "New autocode.sandbox.distro.cache_path")
        if (!cache) throw new Error("Cache input unavailable")
        cache.value = "cache"
        cache.trigger("change")
        const memory = find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")
        if (!memory) throw new Error("Memory input unavailable")
        memory.value = "valid"
        memory.trigger("change")
        memory.value = ""
        memory.trigger("change")
        first.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toHaveLength(1)
        expect(drafts.get("a")?.get("New autocode.memory.directory")).toBe("")
        expect(texts(root)).toContain("Some edits remain unsaved drafts. Review and change them to apply.")
        view()
    })

    test("autosaves model fields and scope-local permission rules with revisioned operations", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "a", role: "active", source: "a", writable: true, revision, settings: {
                directTiers: { fast: { model: { state: "local", raw: "old", effective: "old" } } },
                externalDirectories: { state: "local", raw: [{ id: "7", resource: "/old/*", effect: "ask" }] },
            } }] } }),
            writeSetting: async (request) => { writes.push(request); revision = `r${writes.length + 1}`; return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await Promise.resolve()
        selectSettingsScope(root, "a")
        const model = find(sections.models, (node): boolean => node.dataset.draftKey === "New Direct tiers fast model")
        if (!model) throw new Error("Model unavailable")
        model.value = ""
        model.trigger("change")
        expect(writes).toHaveLength(0)
        model.trigger("blur")
        await Promise.resolve()
        await Promise.resolve()
        expect(writes[0]).toMatchObject({ scopeId: "a", revision: "r1", change: { kind: "tier", tier: "fast", field: "model", op: "set", value: "" } })
        find(sections.models, (node): boolean => node.attributes.get("aria-label") === "Clear Tiers fast model")?.trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        expect(writes[1]).toMatchObject({ scopeId: "a", revision: "r2", change: { kind: "tier", tier: "fast", field: "model", op: "remove" } })
        const resource = find(sections.permissions, (node): boolean => node.tag === "input" && node.value === "/old/*")
        if (!resource) throw new Error("Rule unavailable")
        resource.value = "/new/*"
        resource.trigger("change")
        await Promise.resolve()
        await Promise.resolve()
        expect(writes[2]).toMatchObject({ scopeId: "a", revision: "r3", change: { kind: "externalDirectory", op: "update", id: "7", resource: "/new/*", effect: "ask" } })
        find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Clear rule 1")?.trigger("click")
        expect(writes[3]).toMatchObject({ scopeId: "a", revision: "r4", change: { kind: "externalDirectory", op: "remove", id: "7" } })
        view()
    })

    test("associates every tier variant with ordered suggestions in independent views", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "synthetic-a", writable: true, revision: "r1", settings: {},
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const roots = [new FakeElement(), new FakeElement()]
        const views = roots.map((root): ReturnType<typeof mountSettings> => mountSettings(root as unknown as HTMLElement, transport))
        await flushPromises()
        const tiers = ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"]
        const verify = (root: FakeElement, disabled: boolean): string => {
            const lists = findAll(root, (node): boolean => node.tag === "datalist")
            expect(lists).toHaveLength(1)
            const list = lists[0]
            expect(list.children.map((option): string => option.value)).toEqual(["none", "low", "medium", "high", "xhigh", "max"])
            for (const tier of tiers) {
                const variant = find(root, (node): boolean => node.attributes.get("aria-label") === `Tiers ${tier} variant`)
                const model = find(root, (node): boolean => node.attributes.get("aria-label") === `Tiers ${tier} model`)
                expect(variant?.tag).toBe("input")
                expect(variant?.attributes.get("list")).toBe(list.id)
                expect(variant?.disabled).toBe(disabled)
                expect(model?.attributes.get("list")).toBeUndefined()
            }
            return list.id
        }
        const appliedIds = roots.map((root): string => verify(root, true))
        expect(appliedIds[0]).not.toBe(appliedIds[1])
        for (const root of roots) selectSettingsScope(root, "a")
        const editableIds = roots.map((root): string => verify(root, false))
        expect(new Set([...appliedIds, ...editableIds]).size).toBe(4)
        for (const view of views) view()
    })

    test("saves custom and suggested variants on blur in their selected scope and map", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const values = { direct: "", provider: "" }
        let revision = 1
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [
                { id: "direct", role: "active", source: "synthetic-direct", writable: true, revision: `r${revision}`,
                    settings: { directTiers: { context: { variant: { state: "local", raw: values.direct } } } } },
                { id: "provider", role: "global", source: "synthetic-provider", writable: true, revision: `r${revision}`,
                    settings: { tierSelector: { state: "local", raw: "named" },
                        providerTiers: [{ provider: "named", tiers: { context: { variant: { state: "local", raw: values.provider } } } }] } },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (request.change.kind === "tier" && request.change.op === "set") {
                    values[request.scopeId as keyof typeof values] = request.change.value
                    revision++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        for (const scope of ["direct", "provider"] as const) {
            selectSettingsScope(root, scope)
            const map = scope === "direct" ? { kind: "direct" } : { kind: "provider", provider: "named" }
            const draftTitle = scope === "direct" ? "Direct tiers" : "Named mapping named tiers"
            const list = find(root, (node): boolean => node.tag === "datalist")
            if (!list) throw new Error("Variant suggestions unavailable")
            for (const tier of ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"]) {
                const input = find(root, (node): boolean => node.dataset.draftKey === `New ${draftTitle} ${tier} variant`)
                expect(input?.attributes.get("list")).toBe(list.id)
                expect(input?.attributes.get("aria-label")).toBe(`Tiers ${tier} variant`)
            }
            for (const value of ["custom / Variant", "none", "low", "medium", "high", "xhigh", "max"]) {
                const input = find(root, (node): boolean => node.dataset.draftKey === `New ${draftTitle} context variant`)
                if (!input) throw new Error("Variant input unavailable")
                input.value = value
                const count = writes.length
                input.trigger("change")
                expect(writes).toHaveLength(count)
                input.trigger("blur")
                await flushPromises()
                expect(writes).toHaveLength(count + 1)
                expect(writes[count]).toMatchObject({ scopeId: scope,
                    change: { kind: "tier", map, tier: "context", field: "variant", op: "set", value } })
                expect(find(root, (node): boolean => node.dataset.draftKey === `New ${draftTitle} context variant`)?.value).toBe(value)
            }
        }
        view()
    })

    test("blur and detached tier autosave submit each changed field once", async () => {
        const delayed = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const values = { model: "old-model", variant: "old-variant" }
        let revision = 1
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "a", role: "active", source: "synthetic-a", writable: true, revision: `r${revision}`,
                settings: { directTiers: { context: {
                    model: { state: "local", raw: values.model }, variant: { state: "local", raw: values.variant },
                } } },
            }] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (writes.length === 1) {
                    const result = await delayed.promise
                    if (!result.ok) return result
                }
                if (request.change.kind === "tier" && request.change.op === "set") {
                    values[request.change.field] = request.change.value
                    revision++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "a")
        const model = find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context model")
        const variant = find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context variant")
        if (!model || !variant) throw new Error("Tier fields unavailable")
        model.value = "new-model"
        variant.value = "new-variant"
        model.trigger("change")
        expect(writes).toHaveLength(0)
        model.trigger("blur")
        model.trigger("blur")
        expect(writes).toHaveLength(1)
        delayed.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toEqual([
            { scopeId: "a", revision: "r1", change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "set", value: "new-model" } },
            { scopeId: "a", revision: "r2", change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "variant", op: "set", value: "new-variant" } },
        ])
        find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context variant")?.trigger("blur")
        await flushPromises()
        expect(writes).toHaveLength(2)
        view()
    })

    test("preserves settings draft across success and blocks writes after failure", async () => {
        let reads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => ++reads < 3 ? { ok: true, value: {
                activeScopeId: "scope", scopes: [{ id: "scope", role: "active", source: "config",
                    writable: true, revision: "r", settings: {} }],
            } } : { ok: false, issue: { code: "unavailable" } },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        selectSettingsScope(root, "scope")
        const key = "New autocode.memory.directory"
        const input = find(root, (node): boolean => node.dataset.draftKey === key)
        if (!input) throw new Error("Settings input unavailable")
        input.value = "draft"
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(texts(toastRegion)).toContain("Settings refreshed")
        expect(find(root, (node): boolean => node.dataset.draftKey === key)?.value).toBe("draft")
        expect(reads).toBe(2)
        expect(find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.disabled).toBe(false)
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(reads).toBe(3)
        expect(toastRegion.children).toEqual([])
        expect(texts(root)).toContain("This item is unavailable. Retry refresh before writing.")
        expect(find(root, (node): boolean => node.dataset.draftKey === key)?.value).toBe("draft")
        expect(find(root, (node): boolean => node.dataset.draftKey === key)?.disabled).toBe(true)
        view()
    })

    test("keeps a successful settings refresh when toast rendering fails", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{ id: "scope", role: "active",
                source: "config", writable: true, revision: "r", settings: {} }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        toastRegion.append = (): never => { throw new Error("Toast unavailable") }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        selectSettingsScope(root, "scope")
        expect(texts(root)).not.toContain("Settings could not be loaded. Retry refresh before writing.")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New autocode.memory.directory")?.disabled).toBe(false)
        expect(timers.size).toBe(0)
        view()
    })

    test("keeps profile draft-change notice alongside refresh toast", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const drafts = new Map<string, ProfileDraft>([["scope", { kind: "rest", id: "draft", provider: "", fields: {} }]])
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope")
        await Promise.resolve()
        expect(texts(toastRegion)).toContain("Profiles refreshed")
        expect(texts(root)).toContain("Profile or provider changed or is unavailable; its non-secret draft remains in memory.")
        expect(drafts.get("scope")?.id).toBe("draft")
        view()
        expect(toastRegion.children).toEqual([])
    })

    test("restores non-secret profile draft on refresh and reports failed refresh without toast", async () => {
        let reads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ++reads < 3 ? { ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } } : { ok: false, issue: { code: "unavailable" } },
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport, new Map(), "scope")
        await view.settled()
        find(root, (node): boolean => node.textContent === "Create REST profile")?.trigger("click")
        selectProfileId(root, "rest", "draft")
        await view.refresh()
        const restored = find(root, (node): boolean => node.tag === "form")
        expect(restored && find(root, (node): boolean => node.attributes.get("aria-label") === "Profile ID")?.value).toBe("DRAFT")
        expect(texts(root)).toContain("Non-secret draft restored. Re-enter any secret values.")
        expect(texts(toastRegion)).toContain("Profiles refreshed")
        await view.refresh()
        expect(toastRegion.children).toEqual([])
        expect(texts(root)).toContain("This item is unavailable.")
        view()
    })

    test("ignores profiles completed after disposal", async () => {
        const read = deferred<Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: () => read.promise,
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport)
        view()
        read.resolve({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } })
        await Promise.resolve()
        expect(toastRegion.children).toEqual([])
        expect(root.children).toEqual([])
    })

    test("suppresses profile toast when its directory becomes inactive", async () => {
        const read = deferred<Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: () => read.promise,
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        let active = true
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport, undefined, undefined, undefined, () => active)
        active = false
        read.resolve({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } })
        await Promise.resolve()
        expect(toastRegion.children).toEqual([])
        expect(texts(root)).toContain("Profile ID")
        view()
    })

    test("keeps a successful profile refresh when toast rendering fails", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: { profiles: [], writable: false, issues: [], plaintextDisposition: "unknown" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        toastRegion.append = (): never => { throw new Error("Toast unavailable") }
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        expect(texts(root)).toContain("Profile ID")
        expect(texts(root)).not.toContain("The operation failed.")
        expect(timers.size).toBe(0)
        view()
    })

    test("keeps a successful profile refresh when toast.show throws", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        let calls = 0
        const toast = spyOn(toastModule, "createToast").mockReturnValue({
            show: (): never => { calls++; throw new Error("Toast unavailable") },
            clear: (): void => {},
        })
        try {
            const root = new FakeElement()
            const view = mountProfiles(root as unknown as HTMLElement, transport)
            await Promise.resolve()
            expect(calls).toBe(1)
            expect(texts(root)).toContain("Profile ID")
            expect(texts(root)).not.toContain("The operation failed.")
            expect(find(root, (node): boolean => node.tag === "p" && node.attributes.get("role") === "status")?.textContent).toBe("")
            expect(find(root, (node): boolean => node.textContent === "Create REST profile")?.disabled).toBe(false)
            expect(find(root, (node): boolean => node.textContent === "Refresh")).toBeUndefined()
            view()
        } finally {
            toast.mockRestore()
        }
    })

    test("ignores scope selection during refresh and applies it afterward", async () => {
        const reads: ReturnType<typeof deferred<UiResult<SettingsSnapshot>>>[] = []
        const transport: AutoChamberTransport = {
            readSettings: () => {
                const read = deferred<UiResult<SettingsSnapshot>>()
                reads.push(read)
                return read.promise
            },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const snapshot: SettingsSnapshot = {
            activeScopeId: "scope-a",
            scopes: [
                { id: "scope-a", role: "active", source: "a", writable: true, revision: "a", settings: {} },
                { id: "scope-b", role: "global", source: "b", writable: true, revision: "b", settings: {} },
            ],
        }
        const root = new FakeElement()
        const resolved: (string | undefined)[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(),
            (scopeId): void => { resolved.push(scopeId) })
        reads[0].resolve({ ok: true, value: snapshot })
        await Promise.resolve()
        selectSettingsScope(root, "scope-a")
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        const picker = find(root, (node): boolean => node.tag === "select"
            && node.children.some((option): boolean => option.value === "scope-b"))
        expect(picker).toBeDefined()
        if (!picker) throw new Error("Scope picker unavailable")
        picker.value = "scope-b"
        picker.trigger("change")
        reads[1].resolve({ ok: true, value: snapshot })
        await Promise.resolve()
        expect(resolved).toEqual(["scope-a", "scope-a"])
        expect(reads).toHaveLength(2)
        const current = find(root, (node): boolean => node.tag === "select"
            && node.children.some((option): boolean => option.value === "scope-b"))
        if (!current) throw new Error("Scope picker unavailable")
        expect(current.value).toBe("scope-a")
        current.value = "scope-b"
        current.trigger("change")
        expect(texts(root)).toContain("Selected file: b")
        view()
    })

    test("retains an undispatched edit only in its original scope", async () => {
        const read = deferred<UiResult<SettingsSnapshot>>()
        const transport: AutoChamberTransport = {
            readSettings: () => read.promise,
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, Map<string, string>>()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        read.resolve({ ok: true, value: {
            activeScopeId: "scope-a",
            scopes: [
                { id: "scope-a", role: "active", source: "a", writable: true, revision: "a", settings: {} },
                { id: "scope-b", role: "global", source: "b", writable: true, revision: "b", settings: {} },
            ],
        } })
        await Promise.resolve()
        selectSettingsScope(root, "scope-a")
        const key = "New autocode.memory.directory"
        const input = find(root, (node): boolean => node.dataset.draftKey === key)
        if (!input) throw new Error("Settings input unavailable")
        input.value = "undispatched"
        const label = find(root, (node): boolean => node.children.includes(input))
        if (!label) throw new Error("Settings label unavailable")
        const secret = new FakeInput("input")
        secret.type = "password"
        secret.dataset.draftKey = "secret"
        Object.defineProperty(secret, "value", { get: (): never => { throw new Error("Secret must not be captured") } })
        label.append(secret)
        const scopePicker = (): FakeElement => {
            const picker = find(root, (node): boolean => node.tag === "select"
                && node.children.some((option): boolean => option.value === "scope-b"))
            if (!picker) throw new Error("Scope picker unavailable")
            return picker
        }
        const next = scopePicker()
        next.value = "scope-b"
        next.trigger("change")
        expect(drafts.get("scope-a")?.get(key)).toBe("undispatched")
        expect(drafts.get("scope-a")?.has("secret")).toBe(false)
        expect(drafts.get("scope-b")?.has(key)).toBe(false)
        const previous = scopePicker()
        previous.value = "scope-a"
        previous.trigger("change")
        expect(find(root, (node): boolean => node.dataset.draftKey === key)?.value).toBe("undispatched")
        view()
    })

    test("routes settings to task sections and retains drafts across scope changes", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: {
                activeScopeId: "scope-a",
                scopes: [
                    { id: "scope-a", role: "global", source: "a", writable: true, revision: "a", settings: {} },
                    { id: "scope-b", role: "active", source: "b", writable: true, revision: "b", settings: {} },
                ],
            } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await Promise.resolve()
        selectSettingsScope(root, "scope-a")
        expect(texts(sections.settings)).toContain("autocode.memory.directory")
        expect(texts(sections.models)).toContain("Model tiers")
        expect(texts(sections.models)).not.toContain("Applied tier values are final loader results. Sources can be named mappings or read-only OpenCode wrapper files.")
        expect(texts(sections.models)).not.toContain("Named mappings are not OpenCode provider accounts or credential storage.")
        const table = find(sections.models, (node): boolean => node.tag === "table" && node.attributes.get("aria-label") === "Tiers")
        if (!table) throw new Error("Tiers table unavailable")
        const tierSection = table.parent?.parent?.parent
        expect(tierSection?.children[tierSection.children.length - 1]?.textContent)
            .toBe("context model and variant fall back independently to operator when unset")
        expect(texts(sections.models)).not.toContain("At runtime, context model and variant fall back independently to operator when unset; for a valid model, variant standard is passed as undefined.")
        expect(findAll(sections.models, (node): boolean => node.tag === "table")).toHaveLength(1)
        const selector = find(sections.models, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        expect(selector).toBeDefined()
        expect(find(sections.models, (node): boolean => node.textContent === "Choose named mapping")).toBeUndefined()
        expect(table.parent?.attributes.get("role")).toBe("region")
        expect(table.parent?.tabIndex).toBe(0)
        const head = find(table, (node): boolean => node.tag === "thead")
        expect(head?.children[0].children.map((node): string => `${node.textContent}:${node.attributes.get("scope")}`))
            .toEqual(["Tier:col", "Model:col", "Variant:col"])
        const body = find(table, (node): boolean => node.tag === "tbody")
        const tiers = ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"]
        expect(body?.children).toHaveLength(tiers.length)
        for (const [index, tier] of tiers.entries()) {
            const row = body?.children[index]
            if (!row) throw new Error(`Row unavailable: ${tier}`)
            expect(row.tag).toBe("tr")
            expect(row.children.map((node): string => node.tag)).toEqual(["th", "td", "td"])
            expect(row.children[0].textContent).toBe(tier)
            expect(row.children[0].attributes.get("scope")).toBe("row")
            for (const [column, field] of ["model", "variant"].entries()) {
                const input = find(row.children[column + 1], (node): boolean => node.dataset.draftKey === `New Direct tiers ${tier} ${field}`)
                expect(input?.attributes.get("aria-label")).toBe(`Tiers ${tier} ${field}`)
                expect(find(row.children[column + 1], (node): boolean => node.tag === "details")).toBeDefined()
            }
        }
        expect(texts(sections.credentials)).toContain("credentials.provider")
        expect(texts(sections.permissions)).toContain("permissions.external_directory")
        const key = "New Direct tiers context model"
        const input = find(sections.models, (node): boolean => node.dataset.draftKey === key)
        if (!input?.dataset.draftKey) throw new Error("Model input unavailable")
        const draftKey = input.dataset.draftKey
        input.value = "draft model"
        const picker = (): FakeElement => {
            const found = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "scope-b"))
            if (!found) throw new Error("Scope picker unavailable")
            return found
        }
        const next = picker()
        next.value = "scope-b"
        next.trigger("change")
        const previous = picker()
        previous.value = "scope-a"
        previous.trigger("change")
        expect(find(sections.models, (node): boolean => node.dataset.draftKey === draftKey)?.value).toBe("draft model")
        view()
        expect(sections.models.children).toEqual([])
    })

    test("tier details show only proven field-specific source files", async () => {
        const localFile = "C:\\synthetic\\active\\.opencode\\autocode.jsonc"
        const globalFile = "D:\\synthetic\\global\\autocode.jsonc"
        const modelFile = "E:\\synthetic\\model\\autocode.jsonc"
        const variantFile = "F:\\synthetic\\variant\\autocode.jsonc"
        const operatorFile = "G:\\synthetic\\operator\\autocode.jsonc"
        const posixFile = "/synthetic/project/.opencode/autocode.jsonc"
        const origin = (file: string): { file: string; path: string[]; scopeId: string | null } =>
            ({ file, path: ["autocode", "tiers", "cheap", "model"], scopeId: null })
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [
                { id: "active", role: "active", source: localFile, writable: true, revision: "a1",
                    selectableProviders: ["named"], settings: {
                        tierSelector: { state: "local", raw: "named", effective: "named", sourceOrigin: origin(globalFile) },
                        providerTiers: [{ provider: "named", tiers: {
                            cheap: {
                                model: { state: "overridden", raw: "named/model", effective: "inherited/model", sourceOrigin: origin(modelFile) },
                                variant: { state: "local", raw: "saved-variant", effective: "saved-variant" },
                            },
                            fast: {
                                model: { state: "inherited", effective: "inherited/model", sourceOrigin: origin(modelFile) },
                                variant: { state: "unavailable", raw: "unavailable-variant", effectiveAvailable: false },
                            },
                        } }],
                        directTiers: {
                            cheap: {
                                model: { state: "inherited", effective: "applied/model", sourceOrigin: origin(modelFile), causeOrigin: origin(globalFile) },
                                variant: { state: "inherited", effective: "applied-variant", sourceOrigin: origin(variantFile) },
                            },
                            fast: {
                                model: { state: "unattributed", effective: "unattributed/model", source: modelFile },
                                variant: { state: "inherited", effective: "relative-variant", sourceOrigin: origin("relative/config.jsonc") },
                            },
                            operator: { model: { state: "inherited", effective: "operator/model", sourceOrigin: origin(operatorFile) } },
                            context: {
                                model: { state: "unset", causeOrigin: origin(operatorFile) },
                                variant: { state: "unavailable", effectiveAvailable: false, sourceOrigin: origin(variantFile) },
                            },
                            balanced: { model: { state: "inherited", effective: "posix/model", sourceOrigin: origin(posixFile) } },
                        },
                    } },
                { id: "global", role: "global", source: globalFile, writable: true, revision: "g1", settings: {
                    directTiers: { cheap: {
                        model: { state: "overridden", raw: "global/model", effective: "other/model", sourceOrigin: origin(modelFile) },
                    } },
                    memoryDirectory: { state: "inherited", effective: "synthetic-memory" },
                } },
                { id: "relative", role: "intermediate", source: "relative/config.jsonc", writable: true, revision: "r1", settings: {
                    directTiers: { cheap: { model: { state: "local", raw: "relative/model" } } },
                } },
                { id: "drive-relative", role: "intermediate", source: "C:config.jsonc", writable: true, revision: "d1", settings: {
                    directTiers: { cheap: { model: { state: "local", raw: "relative/model" } } },
                } },
                { id: "unc", role: "intermediate", source: "\\\\synthetic\\share\\autocode.jsonc", writable: true, revision: "u1", settings: {
                    directTiers: { cheap: { model: { state: "local", raw: "unc/model" } } },
                } },
                { id: "posix", role: "intermediate", source: posixFile, writable: true, revision: "p1", settings: {
                    directTiers: { cheap: { model: { state: "local", raw: "posix/model" } } },
                } },
            ] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const drafts = new Map<string, Map<string, string>>([
            ["active", new Map([["New Named mapping named tiers cheap variant", "unfinished"]])],
        ])
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, drafts)
        await flushPromises()
        const detail = (tier: string, field: string): FakeElement => {
            const found = find(root, (node): boolean => node.tag === "details"
                && node.children[0]?.textContent === `Details for Tiers ${tier} ${field}`)
            if (!found) throw new Error("Tier details unavailable")
            return found
        }
        const body = (tier: string, field: string): string[] =>
            detail(tier, field).children.slice(1).flatMap(texts)
        expect(body("cheap", "model")).toEqual([modelFile])
        expect(body("cheap", "variant")).toEqual([variantFile])
        expect(body("fast", "model")).toEqual([])
        expect(body("fast", "variant")).toEqual([])
        expect(body("operator", "model")).toEqual([operatorFile])
        expect(body("context", "model")).toEqual([])
        expect(body("context", "variant")).toEqual([])
        expect(body("balanced", "model")).toEqual([posixFile])
        selectSettingsScope(root, "active")
        expect(body("cheap", "model")).toEqual([localFile])
        expect(body("cheap", "variant")).toEqual([])
        expect(body("fast", "model")).toEqual([])
        expect(body("fast", "variant")).toEqual([])
        const variant = find(root, (node): boolean => node.dataset.draftKey === "New Named mapping named tiers cheap variant")
        if (!variant) throw new Error("Variant input unavailable")
        expect(variant.value).toBe("unfinished")
        variant.value = "saved-variant"
        variant.trigger("input")
        expect(body("cheap", "variant")).toEqual([localFile])
        variant.value = "new-draft"
        variant.trigger("input")
        expect(body("cheap", "variant")).toEqual([])
        selectSettingsScope(root, "global")
        expect(body("cheap", "model")).toEqual([globalFile])
        expect(body("cheap", "variant")).toEqual([])
        expect(texts(root)).toContain('Raw in selected scope: unset; Effective: "synthetic-memory"')
        selectSettingsScope(root, "relative")
        expect(body("cheap", "model")).toEqual([])
        selectSettingsScope(root, "drive-relative")
        expect(body("cheap", "model")).toEqual([])
        selectSettingsScope(root, "unc")
        expect(body("cheap", "model")).toEqual(["\\\\synthetic\\share\\autocode.jsonc"])
        selectSettingsScope(root, "posix")
        expect(body("cheap", "model")).toEqual([posixFile])
        selectSettingsScope(root, "active")
        expect(body("cheap", "variant")).toEqual([])
        expect(writes).toEqual([])
        view()
    })

    test("provider dialogs validate, cancel and confirm only the selected scope", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const pendingWrite = deferred<UiResult<void>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "local", scopes: [{
                id: "local", role: "active", source: "synthetic-local", writable: true, revision: "r1",
                rawProviders: ["local"], selectableProviders: ["local", "inherited"], settings: {
                    tierSelector: { state: "local", raw: "local", effective: "local" },
                    providerTiers: [{ provider: "local", tiers: {} }, { provider: "inherited", tiers: {} }],
                },
            }] } }),
            writeSetting: (request) => { writes.push(request); return pendingWrite.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "New")?.disabled).toBe(true)
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "Delete")?.disabled).toBe(true)
        selectSettingsScope(root, "local")
        const control = (text: string): FakeElement => {
            const found = find(root, (node): boolean => node.tag === "button" && node.textContent === text)
            if (!found) throw new Error(`Missing ${text}`)
            return found
        }
        const create = control("New")
        const remove = find(root, (node): boolean => node.attributes.get("aria-label") === "Delete")
        if (!remove) throw new Error("Delete unavailable")
        expect(create.attributes.get("aria-label")).toBe("New")
        expect(create.parent).toBe(remove.parent)
        expect(create.parent?.children.indexOf(remove)).toBe((create.parent?.children.indexOf(create) ?? -1) + 1)
        expect(create.children.map((child): string => `${child.textContent}:${child.attributes.get("aria-hidden")}`)).toEqual([" +:true"])
        expect(remove.textContent).toBe("Delete")
        expect(remove.children.map((child): string => `${child.textContent}:${child.attributes.get("aria-hidden")}`)).toEqual([" 🗑:true"])
        remove.trigger("click")
        expect(texts(root)).toContain('Delete provider mapping "local" from synthetic-local? This cannot be undone.')
        control("Cancel").trigger("click")
        expect(writes).toEqual([])
        control("New").trigger("click")
        const dialog = find(root, (node): boolean => node.attributes.get("role") === "alertdialog")
        const input = dialog && find(dialog, (node): boolean => node.tag === "input")
        if (!input || !dialog) throw new Error("Provider input unavailable")
        expect((globalThis.document as unknown as { activeElement: FakeElement }).activeElement).toBe(input)
        expect(dialog.attributes.get("aria-modal")).toBeUndefined()
        input.value = "discarded"
        dialog.trigger("keydown", "Escape")
        expect((globalThis.document as unknown as { activeElement: FakeElement }).activeElement).toBe(control("New"))
        expect(writes).toEqual([])
        control("New").trigger("click")
        const reopened = find(root, (node): boolean => node.attributes.get("role") === "alertdialog")
        const nameInput = reopened && find(reopened, (node): boolean => node.tag === "input")
        if (!nameInput) throw new Error("Provider input unavailable")
        expect(nameInput.value).toBe("")
        for (const name of ["", "cheap", "__proto__", "local"]) {
            nameInput.value = name
            control("Create mapping").trigger("click")
            expect(texts(root)).toContain("Enter a valid, unused provider mapping name.")
        }
        expect(writes).toEqual([])
        nameInput.value = "new-provider"
        control("Create mapping").trigger("click")
        expect(writes).toEqual([{ scopeId: "local", revision: "r1", change: { kind: "provider", op: "create", name: "new-provider" } }])
        expect(control("New").disabled).toBe(true)
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "Delete")?.disabled).toBe(true)
        pendingWrite.resolve({ ok: false, issue: { code: "conflict" } })
        await flushPromises()
        expect(texts(root)).toContain("Changes conflict with a newer revision. Refresh before writing again.")
        expect(control("New").disabled).toBe(true)
        view()
    })

    test("selector immediately shows its mapping and blocks scope changes during its write", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const pendingWrite = deferred<UiResult<void>>()
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "local", scopes: [{
                id: "local", role: "active", source: "synthetic-local", writable: true, revision: "r1",
                rawProviders: ["alpha", "beta"], selectableProviders: ["alpha", "beta"],
                settings: { tierSelector: { state: "local", raw: "alpha", effective: "alpha" },
                    providerTiers: [
                        { provider: "alpha", tiers: { context: { model: { state: "local", raw: "alpha/model" } } } },
                        { provider: "beta", tiers: { context: { model: { state: "local", raw: "beta/model" } } } },
                    ] },
            }] } }),
            writeSetting: (request) => { writes.push(request); return pendingWrite.promise },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "local")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New Named mapping alpha tiers context model")?.value).toBe("alpha/model")
        const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        if (!selector) throw new Error("Provider selector unavailable")
        selector.value = "beta"
        selector.trigger("change")
        expect(writes[0]?.change).toEqual({ kind: "scalar", key: "tierSelector", op: "set", value: "beta" })
        const model = find(root, (node): boolean => node.dataset.draftKey === "New Named mapping beta tiers context model")
        expect(model?.value).toBe("beta/model")
        expect(model?.disabled).toBe(true)
        expect(find(root, (node): boolean => node.dataset.scopePicker === "true")?.disabled).toBe(true)
        expect(find(root, (node): boolean => node.textContent === "Choose named mapping")).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "Edit draft mapping")).toBeUndefined()
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "Clear autocode.tier provider")).toBeUndefined()
        pendingWrite.resolve({ ok: false, issue: { code: "conflict" } })
        await flushPromises()
        view()
    })

    test("creates empty mappings and reselects them after refresh", async () => {
        const names: string[] = []
        let selected = ""
        let revision = 1
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "local", role: "active", source: "synthetic-local", writable: true, revision: `r${revision}`,
                rawProviders: [...names], selectableProviders: [...names],
                settings: { tierSelector: { state: selected ? "local" : "unset", ...(selected ? { raw: selected } : {}) },
                    providerTiers: names.map((provider) => ({ provider, tiers: {} })) },
            }] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (request.change.kind === "provider" && request.change.op === "create") {
                    names.push(request.change.name)
                    selected = request.change.name
                } else if (request.change.kind === "scalar" && request.change.key === "tierSelector" && request.change.op === "set") {
                    selected = request.change.value
                }
                revision++
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "local")
        for (const name of ["first", "second"]) {
            find(root, (node): boolean => node.tag === "button" && node.attributes.get("aria-label") === "New")?.trigger("click")
            const dialog = find(root, (node): boolean => node.attributes.get("role") === "alertdialog")
            const input = dialog && find(dialog, (node): boolean => node.tag === "input")
            if (!input) throw new Error("Provider input unavailable")
            input.value = name
            find(dialog!, (node): boolean => node.textContent === "Create mapping")?.trigger("click")
            await flushPromises()
        }
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        if (!selector) throw new Error("Provider selector unavailable")
        expect(selector.value).toBe("second")
        expect(selector.children.filter((item): boolean => item.value === "first" && !item.disabled)).toHaveLength(1)
        selector.value = "first"
        selector.trigger("change")
        await flushPromises()
        expect(writes[2]).toEqual({ scopeId: "local", revision: "r3", change: {
            kind: "scalar", key: "tierSelector", op: "set", value: "first",
        } })
        expect(find(root, (node): boolean => node.dataset.draftKey === "New Named mapping first tiers context model")?.value).toBe("")
        view()
    })

    test("delete confirmation is scoped and inherited-only mappings cannot be deleted", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let selector = "inherited"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "local", role: "active", source: "synthetic-local", writable: true, revision: "r1",
                rawProviders: ["local"], selectableProviders: ["local", "inherited"],
                settings: { tierSelector: { state: "local", raw: selector }, providerTiers: [
                    { provider: "local", tiers: {} }, { provider: "inherited", tiers: {} },
                ] },
            }] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (request.change.kind === "scalar" && request.change.key === "tierSelector" && request.change.op === "set") selector = request.change.value
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "local")
        const remove = (): FakeElement | undefined => find(root, (node): boolean => node.attributes.get("aria-label") === "Delete")
        expect(remove()?.disabled).toBe(true)
        const picker = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        if (!picker) throw new Error("Provider selector unavailable")
        picker.value = "local"
        picker.trigger("change")
        await flushPromises()
        remove()?.trigger("click")
        expect(texts(root)).toContain('Delete provider mapping "local" from synthetic-local? This cannot be undone.')
        const cancel = find(root, (node): boolean => node.textContent === "Cancel")
        const deleteButton = remove()
        if (!cancel || !deleteButton) throw new Error("Delete dialog controls unavailable")
        expect((globalThis.document as unknown as { activeElement: FakeElement }).activeElement).toBe(cancel)
        cancel.trigger("click")
        expect((globalThis.document as unknown as { activeElement: FakeElement }).activeElement).toBe(deleteButton)
        expect(writes).toHaveLength(1)
        remove()?.trigger("click")
        find(root, (node): boolean => node.textContent === "Delete mapping")?.trigger("click")
        expect(writes[1]).toEqual({ scopeId: "local", revision: "r1", change: { kind: "provider", op: "delete", name: "local" } })
        await flushPromises()
        view()
    })

    test("preserves direct context values, provenance, scope-bound autosave and clear", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let revision = "r1"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: {
                activeScopeId: "scope-a",
                scopes: [
                    { id: "scope-a", role: "active", source: "a", writable: true, revision, settings: {
                        directTiers: { context: {
                            model: { state: "local", raw: "local-model", effective: "effective-model", source: "a" },
                            variant: { state: "inherited", effective: "inherited-variant", source: "global" },
                        } },
                    } },
                    { id: "scope-b", role: "global", source: "b", writable: true, revision: "b1", settings: {} },
                ],
            } }),
            writeSetting: async (request) => { writes.push(request); revision = `r${writes.length + 1}`; return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "scope-a")
        const input = (field: string): FakeElement => {
            const found = find(root, (node): boolean => node.dataset.draftKey === `New Direct tiers context ${field}`)
            if (!found) throw new Error(`Context ${field} unavailable`)
            return found
        }
        const picker = (): FakeElement => {
            const found = find(root, (node): boolean => node.tag === "select" && node.children.some((option): boolean => option.value === "scope-b"))
            if (!found) throw new Error("Scope picker unavailable")
            return found
        }
        expect(input("model").value).toBe("local-model")
        expect(input("variant").value).toBe("")
        expect(texts(root)).not.toContain('Raw in selected scope: unset; Effective: "inherited-variant"')
        expect(texts(root)).not.toContain("State: inherited; Source: global")
        input("model").value = "new-model"
        input("model").trigger("blur")
        await flushPromises()
        input("variant").value = "new-variant"
        input("variant").trigger("blur")
        await flushPromises()
        expect(writes[0]).toEqual({ scopeId: "scope-a", revision: "r1",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "set", value: "new-model" } })
        expect(writes[1]).toEqual({ scopeId: "scope-a", revision: "r2",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "variant", op: "set", value: "new-variant" } })
        find(root, (node): boolean => node.attributes.get("aria-label") === "Clear Tiers context model")?.trigger("click")
        await flushPromises()
        expect(writes[2]).toEqual({ scopeId: "scope-a", revision: "r3",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "remove" } })
        const applied = picker()
        applied.value = "$applied"
        applied.trigger("change")
        expect(input("model").value).toBe("effective-model")
        expect(input("variant").value).toBe("inherited-variant")
        expect(input("model").disabled).toBe(true)
        expect(input("variant").disabled).toBe(true)
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "Clear Tiers context model")?.disabled).toBe(true)
        expect(texts(root)).not.toContain('Effective: "inherited-variant"')
        const other = picker()
        other.value = "scope-b"
        other.trigger("change")
        expect(input("model").value).toBe("")
        input("model").value = "scope-b-model"
        input("model").trigger("blur")
        await flushPromises()
        expect(writes[3]).toEqual({ scopeId: "scope-b", revision: "b1",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "set", value: "scope-b-model" } })
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(picker().value).toBe("scope-b")
        expect(find(root, (node): boolean => node.tag === "table" && node.attributes.get("aria-label") === "Tiers")).toBeDefined()
        view()
    })

    test("uses raw selectors per scope and preserves mapping drafts across refresh", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let selected = "alpha"
        const mappings: NonNullable<ScopeView["settings"]["providerTiers"]> = [
            { provider: "alpha", tiers: { context: { model: { state: "local", raw: "alpha-raw", effective: "alpha-effective" } } } },
            { provider: "beta", tiers: { context: { model: { state: "local", raw: "beta-raw", effective: "beta-effective" } } } },
        ]
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [
                { id: "global", role: "global", source: "synthetic-global", writable: true, revision: "g1",
                    selectableProviders: ["alpha", "beta"], settings: {
                        tierSelector: { state: "local", raw: selected, effective: "beta" }, providerTiers: mappings,
                        directTiers: { context: {
                            model: { state: "inherited", effective: "beta-effective" },
                            variant: { state: "unset" },
                        } },
                    } },
                { id: "active", role: "active", source: "synthetic-active", writable: true, revision: "a1",
                    settings: { tierSelector: { state: "inherited", effective: "beta" }, providerTiers: [
                        { provider: "beta", tiers: { context: { model: { state: "inherited", effective: "beta-effective" } } } },
                        { provider: "local-only", tiers: { context: { model: { state: "local", raw: "local-only" } } } },
                    ], directTiers: { context: { model: { state: "inherited", effective: "beta-effective" } } } } },
                { id: "sole", role: "intermediate", source: "synthetic-sole", writable: true, revision: "s1",
                    settings: { tierSelector: { state: "local", raw: "missing" }, providerTiers: [mappings[0]] } },
                { id: "multiple", role: "intermediate", source: "synthetic-multiple", writable: true, revision: "m1",
                    settings: { providerTiers: mappings } },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (request.change.kind === "scalar" && request.change.key === "tierSelector" && request.change.op === "set") selected = request.change.value
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        const picker = (): FakeElement => {
            const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
            if (!selector) throw new Error("Provider selector unavailable")
            return selector
        }
        const input = (key: string): FakeElement | undefined => find(root, (node): boolean => node.dataset.draftKey === `New ${key}`)
        expect(picker().value).toBe("beta")
        expect(picker().disabled).toBe(true)
        expect(input("Direct tiers context model")?.value).toBe("beta-effective")
        selectSettingsScope(root, "global")
        expect(picker().value).toBe("alpha")
        expect(input("Named mapping alpha tiers context model")?.value).toBe("alpha-raw")
        expect(input("Named mapping alpha tiers context variant")?.value).toBe("")
        picker().value = "beta"
        picker().trigger("change")
        await flushPromises()
        const draft = input("Named mapping beta tiers context model")
        if (!draft) throw new Error("Mapping input unavailable")
        draft.value = "unsaved-draft"
        selectSettingsScope(root, "sole")
        expect(picker().value).toBe("missing")
        expect(input("Named mapping missing tiers context model")?.value).toBe("")
        selectSettingsScope(root, "multiple")
        expect(picker().value).toBe("")
        selectSettingsScope(root, "global")
        expect(picker().value).toBe("beta")
        expect(input("Named mapping beta tiers context model")?.value).toBe("unsaved-draft")
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(picker().value).toBe("beta")
        expect(input("Named mapping beta tiers context model")?.value).toBe("unsaved-draft")
        expect(writes).toEqual([{ scopeId: "global", revision: "g1",
            change: { kind: "scalar", key: "tierSelector", op: "set", value: "beta" } }])
        view()
    })

    test("edits the named table selected in each scope", async () => {
        const values: Record<string, Record<string, { model?: string; variant?: string }>> = {
            active: { alpha: { model: "active-alpha", variant: "alpha-variant" }, beta: { model: "active-beta" }, direct: { model: "active-direct" } },
            global: { alpha: { model: "global-alpha" }, beta: { model: "global-beta" }, direct: { model: "global-direct" } },
        }
        const revisions: Record<string, number> = { active: 1, global: 1 }
        const selectors: Record<string, string> = { active: "alpha", global: "alpha" }
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: (["active", "global"] as const).map((id): ScopeView => ({
                id, role: id, source: `synthetic-${id}`, writable: true, revision: `${id}-${revisions[id]}`,
                selectableProviders: ["alpha", "beta"], rawProviders: ["alpha", "beta"],
                settings: {
                    tierSelector: { state: "local", raw: selectors[id], effective: selectors[id] },
                    directTiers: { context: {
                        model: { state: "local", raw: values[id].direct.model, effective: "resolved-model" },
                        variant: { state: "inherited", effective: "resolved-variant" },
                    } },
                    providerTiers: ["alpha", "beta"].map((provider) => ({ provider, tiers: { context: {
                        model: { state: "local" as const, raw: values[id][provider].model, effective: `effective-${provider}` },
                        variant: { state: "local" as const, raw: values[id][provider].variant },
                    } } })),
                },
            })) } }),
            writeSetting: async (request) => {
                writes.push(request)
                const change = request.change
                if (change.kind === "tier" && change.tier === "context") {
                    const target = change.map.kind === "direct" ? "direct" : change.map.provider
                    values[request.scopeId][target][change.field] = change.op === "set" ? change.value : undefined
                    revisions[request.scopeId]++
                }
                if (change.kind === "scalar" && change.key === "tierSelector" && change.op === "set") {
                    selectors[request.scopeId] = change.value
                    revisions[request.scopeId]++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        const control = (field: string): FakeElement => {
            const found = find(root, (node): boolean => node.attributes.get("aria-label") === `Tiers context ${field}`)
            if (!found) throw new Error("Tier field unavailable")
            return found
        }
        const choose = async (name: string): Promise<void> => {
            const picker = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
            if (!picker) throw new Error("Provider selector unavailable")
            picker.value = name
            picker.trigger("change")
            await flushPromises()
        }
        expect(control("model").value).toBe("resolved-model")
        expect(control("variant").value).toBe("resolved-variant")
        expect(control("model").disabled).toBe(true)
        selectSettingsScope(root, "active")
        expect(control("model").value).toBe("active-alpha")
        expect(control("variant").value).toBe("alpha-variant")
        control("model").value = "alpha-draft"
        control("model").trigger("blur")
        await flushPromises()
        control("variant").value = "new-variant"
        control("variant").trigger("blur")
        await flushPromises()
        find(root, (node): boolean => node.attributes.get("aria-label") === "Clear Tiers context variant")?.trigger("click")
        await flushPromises()
        await choose("beta")
        control("model").value = "beta-edited"
        control("model").trigger("blur")
        await flushPromises()
        selectSettingsScope(root, "global")
        expect(control("model").value).toBe("global-alpha")
        control("variant").value = "global-variant"
        control("variant").trigger("blur")
        await flushPromises()
        selectSettingsScope(root, "active")
        expect(control("model").value).toBe("beta-edited")
        await choose("alpha")
        expect(control("model").value).toBe("alpha-draft")
        expect(control("variant").value).toBe("")
        expect(findAll(root, (node): boolean => node.tag === "table" && node.attributes.get("aria-label") === "Tiers")).toHaveLength(1)
        expect(texts(root)).not.toContain("Direct tiers")
        expect(texts(root)).not.toContain("Named mapping alpha tiers")
        expect(writes).toEqual([
            { scopeId: "active", revision: "active-1", change: { kind: "tier", map: { kind: "provider", provider: "alpha" }, tier: "context", field: "model", op: "set", value: "alpha-draft" } },
            { scopeId: "active", revision: "active-2", change: { kind: "tier", map: { kind: "provider", provider: "alpha" }, tier: "context", field: "variant", op: "set", value: "new-variant" } },
            { scopeId: "active", revision: "active-3", change: { kind: "tier", map: { kind: "provider", provider: "alpha" }, tier: "context", field: "variant", op: "remove" } },
            { scopeId: "active", revision: "active-4", change: { kind: "scalar", key: "tierSelector", op: "set", value: "beta" } },
            { scopeId: "active", revision: "active-5", change: { kind: "tier", map: { kind: "provider", provider: "beta" }, tier: "context", field: "model", op: "set", value: "beta-edited" } },
            { scopeId: "global", revision: "global-1", change: { kind: "tier", map: { kind: "provider", provider: "alpha" }, tier: "context", field: "variant", op: "set", value: "global-variant" } },
            { scopeId: "active", revision: "active-6", change: { kind: "scalar", key: "tierSelector", op: "set", value: "alpha" } },
        ])
        view()
    })

    test("blocks provider changes while a named tier write is pending", async () => {
        const delayed = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const models: Record<string, string> = { alpha: "alpha-model", beta: "beta-model" }
        let revision = 1
        let selected = "alpha"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [{
                id: "active", role: "active", source: "synthetic-active", writable: true, revision: `r${revision}`,
                selectableProviders: ["alpha", "beta"],
                settings: { tierSelector: { state: "local", raw: selected }, providerTiers: ["alpha", "beta"].map((provider) => ({
                    provider, tiers: { context: { model: { state: "local" as const, raw: models[provider] } } },
                })) },
            }] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (writes.length === 1) {
                    const result = await delayed.promise
                    if (!result.ok) return result
                }
                const change = request.change
                if (change.kind === "tier" && change.map.kind === "provider" && change.op === "set") {
                    models[change.map.provider] = change.value
                    revision++
                }
                if (change.kind === "scalar" && change.key === "tierSelector" && change.op === "set") {
                    selected = change.value
                    revision++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "active")
        const model = (): FakeElement => {
            const input = find(root, (node): boolean => node.attributes.get("aria-label") === "Tiers context model")
            if (!input) throw new Error("Tier model unavailable")
            return input
        }
        const picker = (): FakeElement => {
            const found = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
            if (!found) throw new Error("Provider selector unavailable")
            return found
        }
        model().value = "alpha-edited"
        model().trigger("blur")
        expect(picker().disabled).toBe(true)
        picker().value = "beta"
        picker().trigger("change")
        expect(model().value).toBe("alpha-edited")
        expect(writes).toHaveLength(1)
        picker().value = "alpha"
        delayed.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toEqual([
            { scopeId: "active", revision: "r1", change: { kind: "tier", map: { kind: "provider", provider: "alpha" }, tier: "context", field: "model", op: "set", value: "alpha-edited" } },
        ])
        expect(model().value).toBe("alpha-edited")
        picker().value = "beta"
        picker().trigger("change")
        await flushPromises()
        expect(writes[1]).toEqual({ scopeId: "active", revision: "r2", change: { kind: "scalar", key: "tierSelector", op: "set", value: "beta" } })
        expect(model().value).toBe("beta-model")
        view()
    })

    test("syncs named mapping when the active tier selector changes without writing mapping values", async () => {
        const delayed = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let provider = "alpha"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "global", scopes: [{
                id: "global", role: "global", source: "synthetic-global", writable: true, revision: "g1",
                selectableProviders: ["alpha", "beta"], settings: {
                    tierSelector: { state: "local", raw: provider, effective: provider },
                    directTiers: { context: { model: { state: "inherited", effective: `${provider}-effective` } } },
                    providerTiers: [
                        { provider: "alpha", tiers: { context: { model: { state: "local", raw: "alpha-map", effective: "alpha-map" } } } },
                        { provider: "beta", tiers: { context: { model: { state: "local", raw: "beta-map", effective: "beta-map" } } } },
                    ],
                },
            }] } }),
            writeSetting: async (request) => {
                writes.push(request)
                const result = await delayed.promise
                if (result.ok) provider = "beta"
                return result
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "global")
        const picker = (): FakeElement | undefined => find(root, (node): boolean =>
            node.dataset.draftKey === "New autocode.tier provider")
        expect(picker()?.value).toBe("alpha")
        provider = "beta"
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(picker()?.value).toBe("beta")
        provider = "alpha"
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        await flushPromises()
        expect(picker()?.value).toBe("alpha")
        expect(writes).toEqual([])
        const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        if (!selector) throw new Error("Tier selector unavailable")
        selector.value = "beta"
        selector.trigger("change")
        expect(picker()?.value).toBe("beta")
        expect(find(root, (node): boolean => node.dataset.draftKey === "New Named mapping beta tiers context model")?.value).toBe("beta-map")
        delayed.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(picker()?.value).toBe("beta")
        expect(writes).toEqual([{ scopeId: "global", revision: "g1", change: {
            kind: "scalar", key: "tierSelector", op: "set", value: "beta",
        } }])
        view()
    })

    test("defaults to applied tier values and preserves an explicitly selected scope", async () => {
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let model = "active-model"
        let provider = "alpha"
        let revision = 1
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [
                { id: "global", role: "global", source: "synthetic-global", writable: true, revision: "g1", settings: {
                    directTiers: { context: { model: { state: "local", raw: "global-model", effective: `merged-${provider}-${model}` } } },
                } },
                { id: "active", role: "active", source: "synthetic-active", writable: true, revision: `a${revision}`,
                    selectableProviders: ["alpha", "beta"], settings: {
                        tierSelector: { state: "local", raw: provider, effective: provider },
                        directTiers: { context: {
                            model: { state: "local", raw: model, effective: `merged-${provider}-${model}` },
                            variant: { state: "inherited", effective: "merged-variant" },
                        } },
                        providerTiers: ["alpha", "beta"].map((name) => ({ provider: name, tiers: { context: {
                            model: { state: "local" as const, raw: model }, variant: { state: "unset" as const },
                        } } })),
                    } },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                const change = request.change
                if (change.kind === "tier" && change.op === "set" && change.field === "model") model = change.value
                if (change.kind === "scalar" && change.key === "tierSelector" && change.op === "set") provider = change.value
                revision++
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const appliedSignals: boolean[] = []
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, undefined, undefined, undefined,
            (applied): void => { appliedSignals.push(applied) })
        await flushPromises()
        const control = (key: string): FakeElement => {
            const input = find(root, (node): boolean => node.dataset.draftKey === `New ${key}`)
            if (!input) throw new Error("Settings control unavailable")
            return input
        }
        const scope = (): string | undefined => find(root, (node): boolean => node.dataset.scopePicker === "true")?.value
        const refresh = async (): Promise<void> => {
            find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
            await flushPromises()
        }
        expect(scope()).toBe("$applied")
        expect(appliedSignals).toEqual([true])
        expect(control("Direct tiers context model").value).toBe("merged-alpha-active-model")
        expect(control("Direct tiers context variant").value).toBe("merged-variant")
        expect(control("Direct tiers context model").disabled).toBe(true)
        expect(control("Direct tiers context variant").disabled).toBe(true)
        await refresh()
        expect(scope()).toBe("$applied")
        selectSettingsScope(root, "active")
        expect(control("Named mapping alpha tiers context model").value).toBe("active-model")
        expect(control("Named mapping alpha tiers context variant").value).toBe("")
        expect(control("Named mapping alpha tiers context model").disabled).toBe(false)
        control("autocode.tier provider").value = "beta"
        control("autocode.tier provider").trigger("change")
        await flushPromises()
        expect(scope()).toBe("active")
        expect(control("Named mapping beta tiers context model").value).toBe("active-model")
        control("Named mapping beta tiers context model").value = "edited-model"
        control("Named mapping beta tiers context model").trigger("blur")
        await flushPromises()
        expect(writes).toEqual([
            { scopeId: "active", revision: "a1", change: { kind: "scalar", key: "tierSelector", op: "set", value: "beta" } },
            { scopeId: "active", revision: "a2", change: { kind: "tier", map: { kind: "provider", provider: "beta" }, tier: "context", field: "model", op: "set", value: "edited-model" } },
        ])
        await refresh()
        expect(scope()).toBe("active")
        expect(control("Named mapping beta tiers context model").value).toBe("edited-model")
        selectSettingsScope(root, "global")
        expect(control("Direct tiers context model").value).toBe("global-model")
        expect(control("Direct tiers context variant").value).toBe("")
        await refresh()
        expect(scope()).toBe("global")
        selectSettingsScope(root, "$applied")
        expect(control("Direct tiers context model").value).toBe("merged-beta-edited-model")
        expect(control("Direct tiers context model").disabled).toBe(true)
        view()
    })

    test("leaves direct model and variant blank when only effective values exist", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [{
                id: "active", role: "active", source: "synthetic-active", writable: true, revision: "a1",
                settings: { directTiers: { context: {
                    model: { state: "inherited", effective: "effective-model" },
                    variant: { state: "inherited", effective: "effective-variant" },
                } } },
            }] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "active")
        for (const field of ["model", "variant"]) {
            expect(find(root, (node): boolean => node.dataset.draftKey === `New Direct tiers context ${field}`)?.value).toBe("")
        }
        expect(texts(root)).not.toContain('Raw in selected scope: unset; Effective: "effective-model"')
        expect(texts(root)).not.toContain('Raw in selected scope: unset; Effective: "effective-variant"')
        view()
    })

    test("synchronizes direct tier fields with synthetic selected scopes and persisted writes", async () => {
        const values: Record<string, { model?: string; variant?: string; revision: number }> = {
            global: { model: "global-model", variant: "global-variant", revision: 1 },
            active: { model: "active-model", variant: "active-variant", revision: 1 },
            missing: { revision: 1 },
        }
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        const snapshot = (): SettingsSnapshot => ({
            activeScopeId: "active",
            scopes: (["global", "active", "missing"] as const).map((id): ScopeView => ({
                id, role: id === "missing" ? "intermediate" : id, source: `synthetic-${id}`,
                scopeState: id === "missing" ? "missing" : "valid", writable: true,
                revision: `${id}-${values[id].revision}`,
                settings: { directTiers: { context: {
                    model: { state: values[id].model === undefined ? "inherited" : "local", raw: values[id].model, effective: "effective-model" },
                    variant: { state: values[id].variant === undefined ? "inherited" : "local", raw: values[id].variant, effective: "effective-variant" },
                } } },
            })),
        })
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: snapshot() }),
            writeSetting: async (request) => {
                writes.push(request)
                const change = request.change
                if (change.kind === "tier" && change.map.kind === "direct" && change.tier === "context") {
                    values[request.scopeId][change.field] = change.op === "set" ? change.value : undefined
                    values[request.scopeId].revision++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "active")
        const control = (field: string): FakeElement => {
            const input = find(root, (node): boolean => node.dataset.draftKey === `New Direct tiers context ${field}`)
            if (!input) throw new Error("Direct tier input unavailable")
            return input
        }
        const select = (id: string): void => {
            const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
            if (!picker) throw new Error("Scope picker unavailable")
            picker.value = id
            picker.trigger("change")
        }
        expect(find(root, (node): boolean => node.dataset.scopePicker === "true")?.value).toBe("active")
        expect(control("model").value).toBe("active-model")
        expect(control("variant").value).toBe("active-variant")
        select("global")
        expect(control("model").value).toBe("global-model")
        expect(control("variant").value).toBe("global-variant")
        select("missing")
        expect(control("model").value).toBe("")
        expect(control("variant").value).toBe("")
        select("global")
        for (const field of ["model", "variant"] as const) {
            control(field).value = `edited-${field}`
            control(field).trigger("blur")
            await flushPromises()
            expect(control(field).value).toBe(`edited-${field}`)
        }
        expect(writes).toEqual([
            { scopeId: "global", revision: "global-1", change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "set", value: "edited-model" } },
            { scopeId: "global", revision: "global-2", change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "variant", op: "set", value: "edited-variant" } },
        ])
        select("active")
        expect(control("model").value).toBe("active-model")
        select("global")
        expect(control("model").value).toBe("edited-model")
        expect(control("variant").value).toBe("edited-variant")
        find(root, (node): boolean => node.textContent === "Refresh" && node.tag === "button")?.trigger("click")
        await flushPromises()
        expect(control("model").value).toBe("edited-model")
        find(root, (node): boolean => node.attributes.get("aria-label") === "Clear Tiers context model")?.trigger("click")
        await flushPromises()
        expect(writes[2]).toEqual({ scopeId: "global", revision: "global-3",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "remove" } })
        expect(control("model").value).toBe("")
        expect(control("variant").value).toBe("edited-variant")
        select("$applied")
        expect(control("model").value).toBe("effective-model")
        expect(control("model").disabled).toBe(true)
        expect(texts(root)).not.toContain("Final resolved tiers")
        view()
    })

    test("blocks scope switching until a delayed direct tier write completes in its original scope", async () => {
        const delayed = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let activeModel = "active-model"
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [
                { id: "active", role: "active", source: "synthetic-active", writable: true, revision: "a1",
                    settings: { directTiers: { context: { model: { state: "local", raw: activeModel } } } } },
                { id: "global", role: "global", source: "synthetic-global", writable: true, revision: "g1",
                    settings: { directTiers: { context: { model: { state: "local", raw: "global-model" } } } } },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                const result = await delayed.promise
                if (result.ok && request.change.kind === "tier" && request.change.op === "set") activeModel = request.change.value
                return result
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "active")
        const model = (): FakeElement => {
            const input = find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context model")
            if (!input) throw new Error("Direct model unavailable")
            return input
        }
        const picker = (): FakeElement => {
            const select = find(root, (node): boolean => node.dataset.scopePicker === "true")
            if (!select) throw new Error("Scope picker unavailable")
            return select
        }
        model().value = "edited-active-model"
        model().trigger("blur")
        expect(picker().disabled).toBe(true)
        picker().value = "global"
        picker().trigger("change")
        delayed.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(writes).toEqual([{ scopeId: "active", revision: "a1",
            change: { kind: "tier", map: { kind: "direct" }, tier: "context", field: "model", op: "set", value: "edited-active-model" } }])
        expect(picker().value).toBe("active")
        expect(model().value).toBe("edited-active-model")
        expect(picker().disabled).toBe(false)
        picker().value = "global"
        picker().trigger("change")
        expect(model().value).toBe("global-model")
        expect(writes).toHaveLength(1)
        view()
    })

    test("blocks named edits and scope changes during a delayed provider transition", async () => {
        const delayed = deferred<UiResult<void>>()
        const writes: Parameters<AutoChamberTransport["writeSetting"]>[0][] = []
        let provider = "alpha"
        let model = "active-model"
        let revision = 1
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { activeScopeId: "active", scopes: [
                { id: "active", role: "active", source: "synthetic-active", writable: true, revision: `a${revision}`,
                    selectableProviders: ["alpha", "beta"], settings: {
                        tierSelector: { state: "local", raw: provider, effective: provider },
                        directTiers: { context: {
                            model: { state: "local", raw: model, effective: `${provider}-effective` },
                            variant: { state: "inherited", effective: `${provider}-variant` },
                        } },
                        providerTiers: [
                            { provider: "alpha", tiers: { context: { model: { state: "local", raw: "alpha-map" } } } },
                            { provider: "beta", tiers: { context: { model: { state: "local", raw: model } } } },
                        ],
                    } },
                { id: "global", role: "global", source: "synthetic-global", writable: true, revision: "g1", settings: {
                    directTiers: { context: { model: { state: "local", raw: "global-model", effective: "beta-effective" } } },
                } },
            ] } }),
            writeSetting: async (request) => {
                writes.push(request)
                if (request.change.kind === "scalar") {
                    const result = await delayed.promise
                    if (result.ok) { provider = "beta"; revision++ }
                    return result
                }
                if (request.change.kind === "tier" && request.change.op === "set") {
                    model = request.change.value
                    revision++
                }
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await flushPromises()
        selectSettingsScope(root, "active")
        const input = (): FakeElement => {
            const found = find(root, (node): boolean => node.attributes.get("aria-label") === "Tiers context model")
            if (!found) throw new Error("Tier model unavailable")
            return found
        }
        const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        if (!selector) throw new Error("Provider selector unavailable")
        selector.value = "beta"
        selector.trigger("change")
        const scopePicker = find(root, (node): boolean => node.dataset.scopePicker === "true")
        if (!scopePicker) throw new Error("Scope picker unavailable")
        expect(scopePicker.disabled).toBe(true)
        scopePicker.value = "global"
        scopePicker.trigger("change")
        expect(input().value).toBe("active-model")
        expect(input().disabled).toBe(true)
        expect(writes).toHaveLength(1)
        delayed.resolve({ ok: true, value: undefined })
        await flushPromises()
        expect(input().disabled).toBe(false)
        input().value = "queued-model"
        input().trigger("blur")
        await flushPromises()
        expect(writes).toEqual([
            { scopeId: "active", revision: "a1", change: { kind: "scalar", key: "tierSelector", op: "set", value: "beta" } },
            { scopeId: "active", revision: "a2", change: { kind: "tier", map: { kind: "provider", provider: "beta" }, tier: "context", field: "model", op: "set", value: "queued-model" } },
        ])
        expect(input().value).toBe("queued-model")
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "Tiers context variant")?.value).toBe("")
        const picker = find(root, (node): boolean => node.dataset.scopePicker === "true")
        if (!picker) throw new Error("Scope picker unavailable")
        picker.value = "global"
        picker.trigger("change")
        expect(input().value).toBe("global-model")
        view()
    })

    test("ignores a stale direct tier read after suspension", async () => {
        const reads: ReturnType<typeof deferred<UiResult<SettingsSnapshot>>>[] = []
        const snapshot = (raw: string): SettingsSnapshot => ({ activeScopeId: "active", scopes: [{
            id: "active", role: "active", source: "synthetic-active", writable: true, revision: raw,
            settings: { directTiers: { context: { model: { state: "local", raw } } } },
        }] })
        const transport: AutoChamberTransport = {
            readSettings: () => {
                const read = deferred<UiResult<SettingsSnapshot>>()
                reads.push(read)
                return read.promise
            },
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        reads[0].resolve({ ok: true, value: snapshot("initial-model") })
        await flushPromises()
        selectSettingsScope(root, "active")
        find(root, (node): boolean => node.tag === "button" && node.textContent === "Refresh")?.trigger("click")
        view.suspend()
        view.resume()
        reads[1].resolve({ ok: true, value: snapshot("stale-model") })
        await flushPromises()
        expect(reads).toHaveLength(3)
        expect(find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context model")?.value).toBe("initial-model")
        reads[2].resolve({ ok: true, value: snapshot("fresh-model") })
        await flushPromises()
        expect(find(root, (node): boolean => node.dataset.draftKey === "New Direct tiers context model")?.value).toBe("fresh-model")
        view()
    })

    test("moves selected-scope rules with compact labeled controls and restores focus at bounds", async () => {
        const rules = [
            { id: "1", resource: "/shared/*", effect: "ask" as const },
            { id: "3", resource: "/shared/private/*", effect: "deny" as const },
            { id: "5", resource: "/shared/public/*", effect: "allow" as const },
        ]
        const snapshot = (ordered: typeof rules, revision: string): SettingsSnapshot => ({
            activeScopeId: "active",
            scopes: [{ id: "active", role: "active", source: "/project/autocode.jsonc", writable: true, revision,
                settings: { externalDirectories: { state: "local", raw: ordered, effective: [rules[2], rules[0], rules[1]] } } }],
        })
        let current = snapshot(rules, "r1")
        const writes: unknown[] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: current }),
            writeSetting: async (request) => {
                writes.push(request)
                current = writes.length === 1
                    ? snapshot([{ ...rules[1], id: "1" }, { ...rules[0], id: "2" }, rules[2]], "r2")
                    : snapshot([{ ...rules[1], id: "1" }, { ...rules[2], id: "4" }, { ...rules[0], id: "5" }], "r3")
                return { ok: true, value: undefined }
            },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await Promise.resolve()
        selectSettingsScope(root, "active")
        const control = (label: string): FakeElement | undefined => find(sections.permissions,
            (node): boolean => node.attributes.get("aria-label") === label)
        expect(control("Move rule 1 up")?.disabled).toBe(true)
        expect(control("Move rule 3 down")?.disabled).toBe(true)
        expect(control("Move rule 2 up")?.textContent).toBe("↑")
        expect(control("Move rule 2 down")?.textContent).toBe("↓")
        const up = control("Move rule 2 up")
        if (!up) throw new Error("Move control unavailable")
        up.focus()
        up.trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        expect(writes).toEqual([{ scopeId: "active", revision: "r1",
            change: { kind: "externalDirectory", op: "move", id: "3", direction: "up" } }])
        expect(globalThis.document.activeElement).toBe(control("Move rule 1 down") as unknown as Element)
        expect(find(sections.permissions, (node): boolean => node.dataset.ruleIndex === "0" && node.dataset.ruleDirection === "up")?.disabled).toBe(true)
        const lists = findAll(sections.permissions, (node): boolean => node.tag === "ol")
        expect(find(lists[0].children[0], (node): boolean => node.tag === "input")?.value).toBe("/shared/private/*")
        expect(texts(lists[1]).filter((text): boolean => text.includes(" — ")).map((text): string => text.split(" — ")[0]))
            .toEqual(["/shared/public/*", "/shared/*", "/shared/private/*"])
        expect(texts(sections.permissions).some((text): boolean => text.includes("unmatched requests ask"))).toBe(true)
        const down = control("Move rule 2 down")
        if (!down) throw new Error("Move control unavailable")
        down.focus()
        down.trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        expect(writes[1]).toEqual({ scopeId: "active", revision: "r2",
            change: { kind: "externalDirectory", op: "move", id: "2", direction: "down" } })
        expect(globalThis.document.activeElement).toBe(control("Move rule 3 up") as unknown as Element)
        expect(control("Move rule 3 down")?.disabled).toBe(true)
        view()
    })

    test("reloads actual rules after a move conflict and reports it in Permissions", async () => {
        const snapshot = (revision: string, resources: string[]): SettingsSnapshot => ({
            activeScopeId: "active",
            scopes: [{ id: "active", role: "active", source: "/project/autocode.jsonc", writable: true, revision,
                settings: { externalDirectories: { state: "local", raw: resources.map((resource, index) => ({
                    id: String(index), resource, effect: "ask" as const,
                })) } } }],
        })
        const writes: unknown[] = []
        let reads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: ++reads === 1
                ? snapshot("old", ["/a", "/b"]) : snapshot("new", ["/other", "/a", "/b"]) }),
            writeSetting: async (request) => { writes.push(request); return { ok: false, issue: { code: "conflict" } } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await Promise.resolve()
        selectSettingsScope(root, "active")
        const down = find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Move rule 1 down")
        if (!down) throw new Error("Move control unavailable")
        down.focus()
        down.trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        expect(reads).toBe(2)
        expect(writes).toEqual([{ scopeId: "active", revision: "old",
            change: { kind: "externalDirectory", op: "move", id: "0", direction: "down" } }])
        expect(texts(sections.permissions)).toContain("Changes conflict with a newer revision. Actual settings refreshed.")
        expect(find(sections.permissions, (node): boolean => node.tag === "input" && node.value === "/other")).toBeDefined()
        expect(find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Move rule 3 down")?.disabled).toBe(true)
        view()
    })

    test("keeps writes blocked when a failed move cannot reload", async () => {
        let reads = 0
        const transport: AutoChamberTransport = {
            readSettings: async () => ++reads === 1 ? { ok: true, value: {
                activeScopeId: "active", scopes: [{ id: "active", role: "active", source: "/project/autocode.jsonc",
                    writable: true, revision: "r1", settings: { externalDirectories: { state: "local", raw: [
                        { id: "0", resource: "/a", effect: "ask" }, { id: "1", resource: "/b", effect: "deny" },
                    ] } } }],
            } } : { ok: false, issue: { code: "unavailable" } },
            writeSetting: async () => ({ ok: false, issue: { code: "failed" } }),
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const sections = { settings: new FakeElement(), models: new FakeElement(), credentials: new FakeElement(), permissions: new FakeElement() }
        const view = mountSettings(root as unknown as HTMLElement, transport, undefined, new Map(), undefined,
            sections as unknown as { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement })
        await Promise.resolve()
        selectSettingsScope(root, "active")
        find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Move rule 1 down")?.trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        expect(reads).toBe(2)
        expect(texts(sections.permissions)).toContain("The operation failed. This item is unavailable. Refresh before writing again.")
        expect(find(sections.permissions, (node): boolean => node.attributes.get("aria-label") === "Move rule 1 down")?.disabled).toBe(true)
        view()
    })

    test("does not create a mapping when its dialog is cancelled", async () => {
        const writes: unknown[] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [{
                id: "scope", role: "active", source: "config", writable: true, revision: "r",
                selectableProviders: ["", "  "], settings: {},
            }] } }),
            writeSetting: async (request) => { writes.push(request); return { ok: true, value: undefined } },
            readProfiles: async () => ({ ok: false, issue: { code: "unavailable" } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const view = mountSettings(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        selectSettingsScope(root, "scope")
        find(root, (node): boolean => node.attributes.get("aria-label") === "New" && node.tag === "button")?.trigger("click")
        const dialog = find(root, (node): boolean => node.attributes.get("role") === "alertdialog")
        const input = dialog && find(dialog, (node): boolean => node.tag === "input")
        if (!input) throw new Error("Mapping dialog unavailable")
        input.value = "draft"
        find(root, (node): boolean => node.textContent === "Cancel" && node.tag === "button")?.trigger("click")
        expect(texts(root)).not.toContain("Named mapping draft tiers")
        expect(texts(root)).not.toContain("Legacy autocode.model / autocode.variant")
        expect(texts(root)).not.toContain("Ignored wrapper legacy contributions")
        expect(texts(root)).not.toContain("Direct tiers")
        expect(texts(root)).toContain("Tiers")
        expect(texts(root)).not.toContain("Final resolved tiers")
        for (const tier of ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"]) expect(texts(root)).toContain(tier)
        const selector = find(root, (node): boolean => node.dataset.draftKey === "New autocode.tier provider")
        expect(selector?.children.some((option): boolean => option.value === "draft")).toBe(false)
        expect(selector?.children.filter((option): boolean => option.value === "")).toHaveLength(1)
        selector?.trigger("change")
        expect(writes).toEqual([])
        view()
    })

    test("scrubs profile inputs and removes the view when draft capture fails", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const drafts = new Map<string, ProfileDraft>()
        drafts.set = (): never => { throw new Error("Draft capture failed") }
        const dispose = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope-a")
        await Promise.resolve()
        const create = find(root, (node): boolean => node.tag === "button" && node.textContent === "Create REST profile")
        if (!create) throw new Error("Profile editor unavailable")
        create.trigger("click")
        selectProfileId(root, "rest", "synthetic")
        const secret = find(root, (node): boolean => node.dataset.autochamberPrivate === "authorization")
        if (!secret) throw new Error("Private field unavailable")
        secret.value = "example"
        expect(() => dispose()).toThrow("Draft capture failed")
        expect(secret.value).toBe("")
        expect(root.children).toEqual([])
    })

    test("shows credential groups and status without prefilling saved fields", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
                profiles: [{ kind: "rest", id: "API", provider: "text", writable: true, revision: "rev", issues: [],
                    fields: { authorization: true, username: false, password: false } }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        expect(texts(root)).not.toContain("REST profiles")
        expect(texts(root)).not.toContain("SSH profiles")
        expect(texts(root)).not.toContain("DB profiles")
        selectProfileId(root, "rest", "api")
        expect(texts(root)).toContain("Configured; unchanged unless set or cleared")
        expect(findAll(root, (node): boolean => node.dataset.autochamberPrivate !== undefined).every((node): boolean => node.value === "")).toBe(true)
        dispose()
    })

    test("preserves valid SSH port drafts and submits digit strings with existing validation and consent", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
                profiles: [{ kind: "ssh", id: "TEST", provider: "text", writable: true, revision: "rev", issues: [],
                    fields: { host: true, username: false, port: false, keyfile: false, agent: true, password: false, keypass: false } }],
            } }),
            writeProfile: async (request) => { writes.push(request); return { ok: true, value: undefined } },
        }
        const root = new FakeElement()
        const drafts = new Map<string, ProfileDraft>()
        let view = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope")
        await flushPromises()
        selectProfileId(root, "ssh", "TEST")
        let port = find(root, (node): boolean => node.attributes.get("aria-label") === "New Port")
        const action = find(root, (node): boolean => node.attributes.get("aria-label") === "Action for Port")
        if (!port || !action) throw new Error("Port controls unavailable")
        expect([port.type, port.min, port.max, port.step, port.placeholder]).toEqual(["number", "1", "65535", "1", String(DEFAULT_SSH_PORT)])
        expect(find(root, (node): boolean => node.attributes.get("aria-label") === "New Host")?.type).toBe("text")
        action.value = "set"
        action.trigger("change")
        port.value = "0022"
        view.setReadOnly(true)
        expect(port.disabled).toBe(true)
        view.setReadOnly(false)
        expect(port.disabled).toBe(false)
        view()
        expect(drafts.get("scope")?.fields.port).toEqual({ action: "set", value: "0022" })
        view = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope")
        await flushPromises()
        port = find(root, (node): boolean => node.attributes.get("aria-label") === "New Port")
        const form = find(root, (node): boolean => node.tag === "form")
        const checks = form && findAll(form, (node): boolean => node.tag === "input" && node.type === "checkbox")
        if (!port || !form || !checks || checks.length !== 1) throw new Error("Restored controls unavailable")
        expect(port.value).toBe("0022")
        port.value = "65536"
        checks[0].checked = true
        form.trigger("submit")
        expect(writes).toEqual([])
        port.value = "0022"
        form.trigger("submit")
        expect(writes).toEqual([])
        port.value = "0022"
        checks[0].checked = true
        form.trigger("submit")
        expect(writes[0]).toMatchObject({ fields: { port: { op: "set", value: "0022" } } })
        expect(writes[0]?.plaintextConsent).toBe(true)
        view()
    })

    test("shows the SSH default without sending an omitted port", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async (request) => { writes.push(request); return { ok: true, value: undefined } },
        }
        const root = new FakeElement()
        const view = mountProfiles(root as unknown as HTMLElement, transport)
        await view.settled()
        find(root, (node): boolean => node.textContent === "Create SSH profile")?.trigger("click")
        selectProfileId(root, "ssh", "synthetic")
        const form = find(root, (node): boolean => node.tag === "form")
        if (!form) throw new Error("Editor unavailable")
        const host = find(form, (node): boolean => node.attributes.get("aria-label") === "New Host")
        const hostAction = find(form, (node): boolean => node.attributes.get("aria-label") === "Action for Host")
        const agent = find(form, (node): boolean => node.attributes.get("aria-label") === "New Agent")
        const agentAction = find(form, (node): boolean => node.attributes.get("aria-label") === "Action for Agent")
        const port = find(form, (node): boolean => node.attributes.get("aria-label") === "New Port")
        const checks = findAll(form, (node): boolean => node.tag === "input" && node.type === "checkbox")
        if (!host || !hostAction || !agent || !agentAction || !port || checks.length !== 1) throw new Error("Controls unavailable")
        expect(port.placeholder).toBe(String(DEFAULT_SSH_PORT))
        expect(port.value).toBe("")
        hostAction.value = "set"
        host.value = "synthetic-host"
        agentAction.value = "set"
        agent.value = "synthetic-agent"
        checks[0].checked = true
        form.trigger("submit")
        expect(writes).toHaveLength(1)
        expect("port" in writes[0].fields).toBe(false)
        view()
    })

    test("shows combined REST status and treats a claimed writable Linux provider as read-only", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                writable: true, issues: [], plaintextDisposition: "unknown", policy: "linux",
                providers: [{ provider: "linux", supported: true, writable: true, issues: [] }],
                profiles: [{ kind: "rest", id: "API", provider: "linux", writable: true, revision: "rev", issues: [],
                    fields: { authorization: true, username: true, password: true } }],
            } }),
            writeProfile: async (request) => { writes.push(request); return { ok: true, value: undefined } },
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport)
        await Promise.resolve()
        expect(texts(root)).toContain("linux: read-only")
        selectProfileId(root, "rest", "API")
        expect(texts(root)).toContain("Authorization: Configured")
        expect(texts(root)).toContain("Username: Configured")
        expect(texts(root)).toContain("Password: Configured")
        const create = find(root, (node): boolean => node.textContent === "Create REST profile")
        expect(create?.disabled).toBe(true)
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        expect(writes).toHaveLength(0)
        dispose()
    })

    test("requires separate plaintext consent and scrubs entered secrets on rejection and write", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async (request) => { writes.push(request); return { ok: true, value: undefined } },
        }
        const root = new FakeElement()
        const drafts = new Map<string, ProfileDraft>()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope")
        await Promise.resolve()
        const create = find(root, (node): boolean => node.textContent === "Create REST profile")
        if (!create) throw new Error("Create unavailable")
        create.trigger("click")
        selectProfileId(root, "rest", "api")
        const form = find(root, (node): boolean => node.tag === "form")
        if (!form) throw new Error("Editor unavailable")
        const group = find(form, (node): boolean => node.tag === "fieldset" && node.children[0]?.textContent === "Authorization")
        const action = group && find(group, (node): boolean => node.tag === "select")
        const secret = group && find(group, (node): boolean => node.tag === "input")
        const checks = findAll(form, (node): boolean => node.tag === "input" && node.type === "checkbox")
        if (!action || !secret || checks.length !== 1) throw new Error("Controls unavailable")
        action.value = "set"
        secret.value = "synthetic-secret"
        form.trigger("submit")
        expect(writes).toHaveLength(0)
        expect(secret.value).toBe("")
        secret.value = "synthetic-secret"
        checks[0].checked = true
        form.trigger("submit")
        expect(writes).toHaveLength(1)
        expect(writes[0]).toMatchObject({ plaintextConsent: true, fields: { authorization: { op: "set", value: "synthetic-secret" } } })
        expect(secret.value).toBe("")
        expect(JSON.stringify([...drafts.values()])).not.toContain("synthetic-secret")
        dispose()
    })

    test("keeps an open profile editor mounted across tab switches", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const tabs = Array.from({ length: 4 }, (): FakeButton => new FakeButton("button"))
        const panels = Array.from({ length: 4 }, (): FakeElement => new FakeElement())
        const root = panels[2]
        const dispose = mountProfiles(root as unknown as HTMLElement, transport, new Map(), "scope-a")
        await Promise.resolve()
        const create = find(root, (node): boolean => node.textContent === "Create REST profile")
        if (!create) throw new Error("Profile editor unavailable")
        create.trigger("click")
        selectProfileId(root, "rest", "synthetic")
        const secret = find(root, (node): boolean => node.dataset.autochamberPrivate === "authorization")
        if (!secret) throw new Error("Private field unavailable")
        secret.value = "example"
        mountTabs(tabs as unknown as HTMLButtonElement[], panels as unknown as HTMLElement[])
        tabs[0].trigger("click")
        expect(root.hidden).toBe(true)
        expect(hasPrivateProfileInputs(root as unknown as HTMLElement)).toBe(true)
        tabs[2].trigger("click")
        expect(root.hidden).toBe(false)
        expect(secret.value).toBe("example")
        dispose()
        expect(secret.value).toBe("")
    })

    test("confirmed transitions clear every marked profile private field", async () => {
        const transport: AutoChamberTransport = {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async () => ({ ok: true, value: undefined }),
        }
        const cases = [
            { kind: "REST", fields: ["authorization", "password"] },
            { kind: "SSH", fields: ["password", "keypass"] },
            { kind: "DB", fields: ["password"] },
        ]
        for (const item of cases) {
            const root = new FakeElement()
            const drafts = new Map<string, ProfileDraft>()
            const dispose = mountProfiles(root as unknown as HTMLElement, transport, drafts, "scope-a")
            await Promise.resolve()
            const create = find(root, (node): boolean => node.tag === "button" && node.textContent === `Create ${item.kind} profile`)
            if (!create) throw new Error("Profile editor unavailable")
            create.trigger("click")
            selectProfileId(root, item.kind.toLowerCase() as "rest" | "ssh" | "db", "synthetic")
            const privateInputs = root.querySelectorAll('input[data-autochamber-private], input[type="password"]')
            expect(privateInputs.map((input): string => input.dataset.autochamberPrivate).sort()).toEqual([...item.fields].sort())
            for (const input of privateInputs) input.value = "example"
            privateInputs[0].type = "text"
            const nonprivate = find(root, (node): boolean => node.attributes.get("aria-label") === "New Username")
            if (!nonprivate) throw new Error("Non-private field unavailable")
            nonprivate.value = "draft"
            nonprivate.trigger("input")
            const element = root as unknown as HTMLElement
            let activated = 0
            const transition = createDirectoryTransition({
                hasSecrets: (): boolean => hasPrivateProfileInputs(element),
                clearSecrets: (): void => clearPrivateProfileInputs(element),
                suspend: (): void => {},
                resume: (): void => {},
                showWarning: (): void => {},
                hideWarning: (): void => {},
                activate: (): void => {
                    activated++
                    if (activated === 2) {
                        expect(privateInputs.every((input): boolean => input.value === "")).toBe(true)
                        expect(nonprivate.value).toBe("draft")
                        dispose()
                    }
                },
            })
            transition.change("/one")
            transition.change("/two")
            expect(transition.waiting()).toBe(true)
            expect(privateInputs.every((input): boolean => input.value === "example")).toBe(true)
            transition.confirm()
            expect(activated).toBe(2)
            expect(privateInputs.every((input): boolean => input.value === "")).toBe(true)
            expect(drafts.get("scope-a")?.id).toBe("SYNTHETIC")
            expect(drafts.get("scope-a")?.fields.username).toEqual({ action: "set", value: "draft" })
            expect(JSON.stringify(drafts.get("scope-a"))).not.toContain("example")
        }
    })
})

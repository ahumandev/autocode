import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mountProfiles } from "./profiles-view.js"
import * as guestActions from "./guest-actions.js"
import type { ProfileDraft } from "./drafts.js"
import type { AutoChamberTransport, ProfilesSnapshot } from "./transport.js"

class FakeElement {
    constructor(readonly tag: string = "") {}
    textContent = ""
    className = ""
    type = ""
    value = ""
    checked = false
    disabled = false
    hidden = false
    dataset: Record<string, string> = {}
    children: FakeElement[] = []
    parent: FakeElement | undefined
    attributes = new Map<string, string>()
    listeners = new Map<string, (event: Event) => void>()

    append(...children: FakeElement[]): void {
        for (const child of children) child.parent = this
        this.children.push(...children)
    }
    replaceChildren(...children: FakeElement[]): void { this.children = children }
    focus(): void {}
    remove(): void {
        if (this.parent) this.parent.children = this.parent.children.filter((child): boolean => child !== this)
        this.parent = undefined
    }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
    addEventListener(name: string, listener: (event: Event) => void): void { this.listeners.set(name, listener) }
    trigger(name: string): void {
        this.listeners.get(name)?.({ target: this, preventDefault: (): void => {} } as unknown as Event)
    }
}

function find(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement | undefined {
    if (matches(node)) return node
    for (const child of node.children) {
        const result = find(child, matches)
        if (result) return result
    }
    return undefined
}

function findAll(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement[] {
    return [...(matches(node) ? [node] : []), ...node.children.flatMap((child): FakeElement[] => findAll(child, matches))]
}

function required(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement {
    const result = find(node, matches)
    if (!result) throw new Error("Expected control unavailable")
    return result
}

function selectId(root: FakeElement, id: string): FakeElement {
    const input = required(root, (node): boolean => node.attributes.get("aria-label") === "Profile ID")
    input.value = id
    input.trigger("input")
    return input
}

describe("credential profile compact rows", () => {
    const originals = new Map<string, PropertyDescriptor | undefined>()
    let actionSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
        const globals: Record<string, unknown> = {
            document: {
                getElementById: (): null => null,
                createElement: (tag: string): FakeElement => new FakeElement(tag),
                createTextNode: (text: string): FakeElement => {
                    const node = new FakeElement()
                    node.textContent = text
                    return node
                },
            },
            window: { addEventListener: (): void => {}, removeEventListener: (): void => {} },
            HTMLInputElement: FakeElement,
        }
        for (const [name, value] of Object.entries(globals)) {
            originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
            Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
        }
        actionSpy = spyOn(guestActions, "mountGuestAction").mockImplementation((root, props) => {
            const control = new FakeElement("button")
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

    function transport(writes: Parameters<AutoChamberTransport["writeProfile"]>[0][], fail: boolean = false): AutoChamberTransport {
        return {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: {
                profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
                providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            } }),
            writeProfile: async (request) => {
                writes.push(request)
                return fail ? { ok: false, issue: { code: "failed" } } : { ok: true, value: undefined }
            },
        }
    }

    test.each([
        { name: "absent catalog", providers: undefined },
        { name: "empty catalog", providers: [] },
        { name: "missing Windows entry", providers: [{ provider: "text" as const, supported: true, writable: true, issues: [] }] },
        { name: "unrecognized status", providers: [{ provider: "windows" as const, supported: true, writable: "unknown" as unknown as boolean, issues: [] }] },
        { name: "missing status", providers: [{ provider: "windows" as const, supported: true, writable: undefined as unknown as boolean, issues: [] }] },
    ])("shows unknown Windows status for $name", async ({ providers }) => {
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "not-required",
            policy: "windows", providers,
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(find(root, (node): boolean => node.textContent === "windows: status unknown")).toBeDefined()
        expect(find(root, (node): boolean => node.textContent === "windows: unavailable for writing")).toBeUndefined()
        dispose()
    })

    test.each([false, true])("shows explicit Windows writable status and preserves selector gating: %s", async (writable) => {
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "windows",
            ...(writable ? { createDestination: "windows" as const } : {}),
            providers: [
                { provider: "text", supported: true, writable: true, issues: [] },
                { provider: "windows", supported: true, writable, issues: [] },
            ],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        const status = `windows: ${writable ? "available for writing" : "unavailable for writing"}`
        expect(find(root, (node): boolean => node.textContent === status)).toBeDefined()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(!writable)
        if (writable) {
            const id = required(root, (node): boolean => node.attributes.get("aria-label") === "Profile ID")
            id.value = "synthetic"
            id.trigger("input")
            expect(find(root, (node): boolean => node.textContent === "Create destination: windows")).toBeDefined()
        }
        dispose()
    })

    test("ignores malformed catalog entries for selection and reports unknown provider statuses", async () => {
        const service = transport([])
        const providers = [
            null, 42, "text", [],
            { provider: "unknown-provider", writable: true, issues: [{ code: "provider-denied" }] },
            { provider: "text", writable: "unknown", issues: [{ code: "provider-locked" }] },
            { provider: "windows", writable: true, issues: null },
            { provider: "text", writable: true, issues: [null] },
            { provider: "linux", writable: "unknown", issues: [] },
        ] as unknown as ProfilesSnapshot["providers"]
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [{ code: "failed" }], plaintextDisposition: "unknown", policy: "text", providers,
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(find(root, (node): boolean => node.textContent === "text: status unknown")).toBeDefined()
        expect(find(root, (node): boolean => node.textContent.includes("Available for writing"))).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent.includes("Writing unavailable"))).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "Credential provider is locked.")).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "Access to the credential provider was denied.")).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "The operation failed.")).toBeDefined()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        dispose()
    })

    test("rejects a destination with ambiguous duplicate catalog entries", async () => {
        const service = transport([])
        const providers = [
            null, { provider: "text", supported: true, writable: true, issues: [] },
            { provider: "text", supported: true, writable: true, issues: null },
            { provider: "windows", writable: true },
            { provider: "unknown-provider", writable: true, issues: [] },
        ] as unknown as ProfilesSnapshot["providers"]
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text", providers,
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        expect(find(root, (node): boolean => node.textContent === "text: status unknown")).toBeDefined()
        dispose()
    })

    test("treats a malformed catalog as unknown without falling back to a resolved provider", async () => {
        const service = transport([])
        const providers = {} as unknown as ProfilesSnapshot["providers"]
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "not-required",
            policy: "windows", providers,
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(find(root, (node): boolean => node.textContent === "windows: status unknown")).toBeDefined()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        dispose()
    })

    test.each([
        { name: "conflicting statuses", statuses: [true, false] },
        { name: "unrecognized duplicate", statuses: [true, "unknown"] },
        { name: "missing duplicate status", statuses: [false, undefined] },
    ])("shows unknown for Windows entries with $name", async ({ statuses }) => {
        const service = transport([])
        const providers = statuses.map((writable) => ({ provider: "windows", supported: true, writable, issues: [] })) as unknown as ProfilesSnapshot["providers"]
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "windows", providers,
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(findAll(root, (node): boolean => node.textContent === "windows: status unknown")).toHaveLength(1)
        expect(find(root, (node): boolean => node.textContent === "windows: available for writing")).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "windows: unavailable for writing")).toBeUndefined()
        dispose()
    })

    test.each([true, false])("treats duplicate Windows statuses as unknown: %s", async (writable) => {
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "windows",
            providers: [
                { provider: "windows", supported: true, writable, issues: [] },
                { provider: "windows", supported: true, writable, issues: [] },
            ],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        const status = "windows: status unknown"
        expect(findAll(root, (node): boolean => node.textContent === status)).toHaveLength(1)
        dispose()
    })

    test("refresh updates Windows status and preserves the profiles success toast", async () => {
        const service = transport([])
        let providers: ProfilesSnapshot["providers"] = [{ provider: "windows", supported: true, writable: false, issues: [] }]
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "windows", providers,
        } })
        const region = new FakeElement()
        document.getElementById = (): HTMLElement => region as unknown as HTMLElement
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        expect(find(root, (node): boolean => node.textContent === "windows: unavailable for writing")).toBeDefined()
        providers = [{ provider: "windows", supported: true, writable: true, issues: [] }]
        expect(await dispose.refresh()).toBe("success")
        expect(find(root, (node): boolean => node.textContent === "windows: available for writing")).toBeDefined()
        expect(find(root, (node): boolean => node.textContent === "windows: unavailable for writing")).toBeUndefined()
        expect(region.children.map((node): string => node.textContent)).toEqual(["Profiles refreshed"])
        providers = undefined
        expect(await dispose.refresh()).toBe("success")
        expect(find(root, (node): boolean => node.textContent === "windows: status unknown")).toBeDefined()
        expect(find(root, (node): boolean => node.textContent === "windows: available for writing")).toBeUndefined()
        expect(region.children.map((node): string => node.textContent)).toEqual(["Profiles refreshed"])
        dispose()
    })

    test("mounts and disposes the cancel action when the editor closes", async () => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport([]))
        await Promise.resolve()
        required(root, (node): boolean => node.textContent === "Create REST profile").trigger("click")
        selectId(root, "synthetic_id")
        expect(actionSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ label: "Cancel", variant: "outline" }))
        required(root, (node): boolean => node.textContent === "Cancel").trigger("click")
        expect(find(root, (node): boolean => node.textContent === "Cancel")).toBeUndefined()
        dispose()
    })

    test("groups labeled value and action controls and restores only non-secret scoped drafts", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const drafts = new Map<string, ProfileDraft>()
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes), drafts, "scope-a")
        await Promise.resolve()
        required(root, (node): boolean => node.textContent === "Create REST profile").trigger("click")
        const id = selectId(root, "synthetic_id")
        const row = required(root, (node): boolean => node.className === "credentials-field-row"
            && node.children[0]?.children[0]?.textContent === "Authorization")
        expect(row.children.map((node): string => node.tag)).toEqual(["div", "input", "select"])
        expect(row.children[1].attributes.get("aria-label")).toBe("New Authorization")
        expect(row.children[2].attributes.get("aria-label")).toBe("Action for Authorization")
        expect(row.children[1].type).toBe("text")
        expect(row.children[1].value).toBe("")
        id.value = "synthetic_id"
        row.children[2].value = "set"
        row.children[2].trigger("change")
        row.children[1].value = "synthetic-secret"
        dispose()
        expect(row.children[1].value).toBe("")
        expect(drafts.get("scope-a")?.id).toBe("SYNTHETIC_ID")
        expect(JSON.stringify(drafts.get("scope-a"))).not.toContain("synthetic-secret")
        expect(drafts.has("scope-b")).toBe(false)
        expect(writes).toHaveLength(0)
        const restored = new FakeElement()
        const disposeRestored = mountProfiles(restored as unknown as HTMLElement, transport(writes), drafts, "scope-a")
        await Promise.resolve()
        expect(required(restored, (node): boolean => node.attributes.get("aria-label") === "Profile ID").value).toBe("SYNTHETIC_ID")
        expect(required(restored, (node): boolean => node.dataset.autochamberPrivate === "authorization").value).toBe("")
        disposeRestored()
    })

    test("applied read-only blocks edits and submission without clearing secrets or independent disabled states", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes))
        dispose.setReadOnly(true)
        await Promise.resolve()
        const create = required(root, (node): boolean => node.textContent === "Create REST profile")
        expect(create.disabled).toBe(true)
        expect(find(root, (node): boolean => node.textContent === "Refresh")).toBeUndefined()
        create.trigger("click")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose.setReadOnly(false)
        create.trigger("click")
        selectId(root, "synthetic_id")
        const form = required(root, (node): boolean => node.tag === "form")
        const rows = findAll(form, (node): boolean => node.className === "credentials-field-row")
        const checks = findAll(form, (node): boolean => node.tag === "input" && node.type === "checkbox")
        const secret = rows[0].children[1]
        const action = rows[0].children[2]
        const omitted = rows[1].children[1]
        action.value = "set"
        action.trigger("change")
        secret.value = "synthetic-secret"
        checks[1].checked = true
        checks[0].checked = true
        expect(secret.disabled).toBe(false)
        expect(omitted.disabled).toBe(false)
        dispose.setReadOnly(true)
        expect(action.disabled).toBe(true)
        expect(secret.disabled).toBe(true)
        expect(required(form, (node): boolean => node.textContent === "Create").disabled).toBe(true)
        expect(required(form, (node): boolean => node.textContent === "Cancel").disabled).toBe(false)
        form.trigger("submit")
        expect(writes).toHaveLength(0)
        expect(secret.value).toBe("synthetic-secret")
        expect(checks.map((check): boolean => check.checked)).toEqual([true, true])
        dispose.setReadOnly(false)
        expect(action.disabled).toBe(false)
        expect(secret.disabled).toBe(false)
        expect(omitted.disabled).toBe(false)
        expect(secret.value).toBe("synthetic-secret")
        expect(checks.map((check): boolean => check.checked)).toEqual([true, true])
        dispose()
        expect(secret.value).toBe("")
    })

    test("a pending profile read applies read-only to controls created after the toggle", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        let resolveRead!: (result: Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>) => void
        service.readProfiles = () => new Promise((resolve): void => { resolveRead = resolve })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        dispose.setReadOnly(true)
        resolveRead({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
            providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
        } })
        await Promise.resolve()
        const create = required(root, (node): boolean => node.textContent === "Create REST profile")
        expect(create.disabled).toBe(true)
        expect(find(root, (node): boolean => node.textContent === "Refresh")).toBeUndefined()
        create.trigger("click")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose.setReadOnly(false)
        expect(create.disabled).toBe(false)
        expect(writes).toHaveLength(0)
        dispose()
    })

    test("refresh restores a scoped draft as read-only and scrubs private values", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const drafts = new Map<string, ProfileDraft>()
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes), drafts, "scope-a")
        await dispose.settled()
        required(root, (node): boolean => node.textContent === "Create REST profile").trigger("click")
        const id = selectId(root, "synthetic_id")
        const secret = required(root, (node): boolean => node.dataset.autochamberPrivate === "authorization")
        id.value = "synthetic_id"
        secret.value = "synthetic-secret"
        dispose.setReadOnly(true)
        void dispose.refresh()
        expect(secret.value).toBe("")
        await Promise.resolve()
        const restoredId = required(root, (node): boolean => node.attributes.get("aria-label") === "Profile ID")
        const restoredSecret = required(root, (node): boolean => node.dataset.autochamberPrivate === "authorization")
        expect(restoredId.value).toBe("SYNTHETIC_ID")
        expect(restoredSecret.value).toBe("")
        expect(restoredSecret.disabled).toBe(true)
        dispose.setReadOnly(false)
        expect(restoredId.disabled).toBe(false)
        expect(restoredSecret.disabled).toBe(false)
        expect(writes).toHaveLength(0)
        dispose()
    })

    test("refresh keeps new profile controls read-only and restores provider-specific gating", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        service.readProfiles = async () => ({ ok: true, value: {
            writable: true, issues: [], plaintextDisposition: "unknown", policy: "text", createDestination: "text",
            providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
            profiles: [
                { kind: "rest", id: "WRITABLE", provider: "text", writable: true, revision: "rev-a", issues: [],
                    fields: { authorization: true, username: false, password: false } },
                { kind: "rest", id: "LOCKED", provider: "text", writable: false, revision: "rev-b", issues: [],
                    fields: { authorization: true, username: false, password: false } },
            ],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        dispose.setReadOnly(true)
        void dispose.refresh()
        await Promise.resolve()
        selectId(root, "WRITABLE")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose.setReadOnly(false)
        selectId(root, "LOCKED")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        selectId(root, "WRITABLE")
        expect(find(root, (node): boolean => node.tag === "form")).toBeDefined()
        expect(writes).toHaveLength(0)
        dispose()
    })

    test.each([false, true])("requires confirmation and plaintext consent before explicit write; failure=%s", async (fail) => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes, fail))
        await Promise.resolve()
        required(root, (node): boolean => node.textContent === "Create REST profile").trigger("click")
        selectId(root, "synthetic_id")
        const form = required(root, (node): boolean => node.tag === "form")
        const row = required(form, (node): boolean => node.className === "credentials-field-row"
            && node.children[0]?.children[0]?.textContent === "Authorization")
        const secret = row.children[1]
        const action = row.children[2]
        const checks = findAll(form, (node): boolean => node.tag === "input" && node.type === "checkbox")
        const submit = required(form, (node): boolean => node.tag === "button" && node.textContent === "Create")
        action.value = "set"
        action.trigger("change")
        secret.value = "synthetic-secret"
        secret.trigger("input")
        expect(writes).toHaveLength(0)
        checks[0].checked = true
        submit.trigger("click")
        expect(writes).toHaveLength(0)
        expect(secret.value).toBe("")
        expect(find(root, (node): boolean => node.textContent === "Confirmation and any required plaintext consent are required; entered values were cleared.")).toBeDefined()
        secret.value = "synthetic-secret"
        checks[0].checked = true
        checks[1].checked = true
        submit.trigger("click")
        expect(writes).toHaveLength(1)
        expect(writes[0]).toMatchObject({ provider: "text", expectedPolicy: "text", confirmed: true, plaintextConsent: true,
            fields: { authorization: { op: "set", value: "synthetic-secret" } } })
        expect(secret.value).toBe("")
        await Promise.resolve()
        if (fail) expect(find(root, (node): boolean => node.textContent.includes("Refresh before writing again."))).toBeDefined()
        expect(writes).toHaveLength(1)
        dispose()
    })
})

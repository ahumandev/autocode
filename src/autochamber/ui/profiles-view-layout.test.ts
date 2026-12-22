import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mountProfiles } from "./profiles-view.js"
import * as guestActions from "./guest-actions.js"
import type { ProfileDraft } from "./drafts.js"
import type { AutoChamberTransport, ProfilesSnapshot } from "./transport.js"

class FakeElement {
    constructor(readonly tag: string = "") {}
    textContent = ""
    className = ""
    id = ""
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

function selectKind(root: FakeElement, kind: string): void {
    const input = required(root, (node): boolean => node.attributes.get("aria-label") === "Profile kind")
    input.value = kind
    input.trigger("change")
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

    test("omits static storage notices while preserving provider errors", async () => {
        const root = new FakeElement()
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: false, issues: [{ code: "provider-unavailable" }], plaintextDisposition: "unknown", policy: "text",
            providers: [{ provider: "text", supported: true, writable: false, issues: [{ code: "provider-unavailable" }] }],
        } })
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        for (const text of ["autocode.credentials.<provider>.<kind>.<profile>.<field>",
            "Windows stores username and password in a Generic Credential", "Linux stores complete profiles in Secret Service",
            "Windows writes update native credentials and config separately; changes are not atomic.",
            "Text profiles use the selected global or worktree scope"]) {
            expect(find(root, (node): boolean => node.textContent.includes(text))).toBeUndefined()
        }
        expect(find(root, (node): boolean => node.textContent === "Credential provider is unavailable.")).toBeDefined()
        dispose()
    })

    test("creates a Linux profile when its writer is available", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "not-required", policy: "linux", createDestination: "linux",
            providers: [{ provider: "linux", supported: true, writable: true, issues: [] }],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectId(root, "api")
        const form = required(root, (node): boolean => node.tag === "form")
        const secret = required(form, (node): boolean => node.attributes.get("aria-label") === "New Authorization")
        expect(secret.type).toBe("password")
        secret.value = "linux-canary"
        secret.trigger("input")
        form.trigger("submit")
        expect(writes[0]).toMatchObject({ provider: "linux", expectedPolicy: "linux", plaintextConsent: false,
            fields: { authorization: { op: "set", value: "linux-canary" } } })
        expect(secret.value).toBe("")
        dispose()
    })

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

    test.each([false, true])("warns only when Windows writing is unavailable and preserves selector gating: %s", async (writable) => {
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            profiles: [], writable: true, issues: [], plaintextDisposition: "unknown", policy: "windows",
            ...(writable ? { createDestination: "windows" as const } : {}),
            providers: [
                { provider: "text", supported: true, writable: true, issues: [] },
                { provider: "windows", supported: true, writable, issues: writable ? [] : [{ code: "provider-denied" }] },
            ],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        const status = `windows: ${writable ? "available for writing" : "unavailable for writing"}`
        expect(find(root, (node): boolean => node.textContent.startsWith("Provider policy is global-only. With auto"))).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent.startsWith("Writes never fall back."))).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent === "Policy: windows")).toBeUndefined()
        const message = find(root, (node): boolean => node.textContent === status)
        if (writable) {
            expect(message).toBeUndefined()
        } else {
            expect(message?.className).toBe("notice")
            expect(find(root, (node): boolean => node.textContent === "Access to the credential provider was denied.")).toBeDefined()
        }
        expect(find(root, (node): boolean => node.textContent === "No service-selected credential destination is available for creation.") !== undefined).toBe(!writable)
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
        expect(find(root, (node): boolean => node.textContent === "No service-selected credential destination is available for creation.")).toBeDefined()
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
        expect(find(root, (node): boolean => node.textContent === "No service-selected credential destination is available for creation.")).toBeDefined()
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
        expect(find(root, (node): boolean => node.textContent === "No service-selected credential destination is available for creation.")).toBeDefined()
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
        expect(find(root, (node): boolean => node.textContent === "windows: available for writing")).toBeUndefined()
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
        const id = selectId(root, "synthetic_id")
        const row = required(root, (node): boolean => node.className === "credentials-field-row"
            && node.children[0]?.children[0]?.textContent === "Authorization")
        expect(row.children.map((node): string => node.tag)).toEqual(["div", "input", "select"])
        expect(row.children[1].attributes.get("aria-label")).toBe("New Authorization")
        expect(row.children[2].attributes.get("aria-label")).toBe("Action for Authorization")
        expect(row.children[1].type).toBe("password")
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
        expect(find(root, (node): boolean => node.textContent === "Refresh")).toBeUndefined()
        selectId(root, "synthetic_id")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose.setReadOnly(false)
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
        checks[0].checked = true
        expect(secret.disabled).toBe(false)
        expect(omitted.disabled).toBe(false)
        dispose.setReadOnly(true)
        expect(action.disabled).toBe(true)
        expect(secret.disabled).toBe(true)
        expect(required(form, (node): boolean => node.textContent === "Create").disabled).toBe(true)
        expect(required(form, (node): boolean => node.textContent === "Cancel").disabled).toBe(true)
        form.trigger("submit")
        expect(writes).toHaveLength(0)
        expect(secret.value).toBe("synthetic-secret")
        expect(checks.map((check): boolean => check.checked)).toEqual([true])
        dispose.setReadOnly(false)
        expect(action.disabled).toBe(false)
        expect(secret.disabled).toBe(false)
        expect(omitted.disabled).toBe(false)
        expect(secret.value).toBe("synthetic-secret")
        expect(checks.map((check): boolean => check.checked)).toEqual([true])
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
        expect(find(root, (node): boolean => node.textContent === "Refresh")).toBeUndefined()
        selectId(root, "synthetic_id")
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose.setReadOnly(false)
        selectId(root, "synthetic_id")
        expect(find(root, (node): boolean => node.tag === "form")).toBeDefined()
        expect(writes).toHaveLength(0)
        dispose()
    })

    test("refresh restores a scoped draft as read-only and scrubs private values", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const drafts = new Map<string, ProfileDraft>()
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes), drafts, "scope-a")
        await dispose.settled()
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

    test.each(["text", "windows", "linux"] as const)("DB %s provider shows connection and masks passwords only for native providers", async (provider) => {
        const drafts = new Map<string, ProfileDraft>()
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            writable: true, issues: [], plaintextDisposition: "unknown", policy: "auto", createDestination: provider,
            providers: [
                { provider, supported: true, writable: true, issues: [] },
                ...(provider === "text" ? [{ provider: "windows" as const, supported: true, writable: true, issues: [] }]
                    : [{ provider: "text" as const, supported: true, writable: true, issues: [] }]),
            ],
            profiles: [{
                kind: "db", id: "EXISTING", provider: provider === "text" ? "windows" : "text", writable: true,
                revision: "rev", issues: [], fields: { connection: true, username: true, password: true },
                values: { username: "user", connection: "mysql://user:embedded@localhost/db", password: "synthetic-stored" },
            }],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service, drafts, "scope")
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "new")
        const connection = required(root, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const password = required(root, (node): boolean => node.attributes.get("aria-label") === "New Password")
        expect(connection.type).toBe("text")
        expect(password.type).toBe(provider === "text" ? "text" : "password")
        expect(connection.dataset.autochamberPrivate).toBe("connection")
        expect(password.dataset.autochamberPrivate).toBe("password")
        connection.value = "mysql://localhost/db"
        password.value = "synthetic-secret"
        connection.trigger("input")
        password.trigger("input")
        selectId(root, "existing")
        expect(connection.value).toBe("")
        expect(password.value).toBe("")
        const existingConnection = required(root, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const existingPassword = required(root, (node): boolean => node.attributes.get("aria-label") === "New Password")
        expect(existingConnection.type).toBe("text")
        expect(existingPassword.type).toBe(provider === "text" ? "password" : "text")
        expect(existingConnection.value).toBe("mysql://user:embedded@localhost/db")
        expect(existingPassword.value).toBe(provider === "text" ? "" : "synthetic-stored")
        for (const field of ["Connection", "Password"]) {
            const action = required(root, (node): boolean => node.attributes.get("aria-label") === `Action for ${field}`)
            action.value = "set"
            action.trigger("change")
        }
        expect(existingConnection.disabled).toBe(false)
        expect(existingPassword.disabled).toBe(false)
        existingConnection.value = "mysql://localhost/other"
        existingPassword.value = "another-secret"
        dispose()
        expect(existingConnection.value).toBe("")
        expect(existingPassword.value).toBe("")
        expect(JSON.stringify([...drafts.values()])).not.toContain("another-secret")
        expect(JSON.stringify([...drafts.values()])).not.toContain("mysql://localhost/other")
    })

    test.each(["rest", "ssh"])("%s passwords remain masked with text provider", async (kind) => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport([]))
        await dispose.settled()
        selectKind(root, kind)
        selectId(root, "new")
        expect(required(root, (node): boolean => node.attributes.get("aria-label") === "New Password").type).toBe("password")
        dispose()
    })

    test("displays and clears existing text DB values in read-only scope", async () => {
        const service = transport([])
        service.readProfiles = async () => ({ ok: true, value: {
            writable: false, issues: [], plaintextDisposition: "unknown", policy: "text",
            providers: [{ provider: "text", supported: true, writable: false, issues: [] }],
            profiles: [{
                kind: "db", id: "EXISTING", provider: "text", writable: false, issues: [],
                fields: { connection: true, username: false, password: true },
                values: { connection: "postgres://localhost/db", password: "synthetic-secret" },
            }],
        } })
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "existing")
        const connection = required(root, (node): boolean => node.attributes.get("aria-label") === "Connection")
        const password = required(root, (node): boolean => node.attributes.get("aria-label") === "Password")
        expect(connection.value).toBe("postgres://localhost/db")
        expect(password.value).toBe("synthetic-secret")
        expect(connection.dataset.autochamberPrivate).toBe("connection")
        expect(password.dataset.autochamberPrivate).toBe("password")
        dispose()
        expect(connection.value).toBe("")
        expect(password.value).toBe("")
    })

    test("DB create reports each invalid field without clearing values and accepts corrections", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes))
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const username = required(form, (node): boolean => node.attributes.get("aria-label") === "New Username")
        const password = required(form, (node): boolean => node.attributes.get("aria-label") === "New Password")
        connection.value = "unsupported://host"
        username.value = "   "
        password.value = "synthetic-secret"
        for (const input of [connection, username, password]) input.trigger("input")
        const consent = required(form, (node): boolean => node.type === "checkbox")
        consent.checked = true
        const submit = required(form, (node): boolean => node.tag === "button" && node.textContent === "Create")
        submit.trigger("click")
        expect(writes).toHaveLength(0)
        expect(find(root, (node): boolean => node === form)).toBeDefined()
        expect([connection.value, username.value, password.value]).toEqual(["unsupported://host", "   ", "synthetic-secret"])
        expect(consent.checked).toBe(true)
        expect(connection.attributes.get("aria-invalid")).toBe("true")
        expect(username.attributes.get("aria-invalid")).toBe("true")
        expect(password.attributes.get("aria-invalid")).toBe("false")
        const connectionError = required(form, (node): boolean => node.textContent.includes("PostgreSQL, MySQL"))
        const usernameError = required(form, (node): boolean => node.textContent === "Enter a nonblank value or omit this field.")
        expect(connectionError.className).toBe("notice danger")
        expect(usernameError.className).toBe("notice danger")
        const status = required(root, (node): boolean => node.textContent === "Correct the indicated profile fields.")
        expect(status.className).toBe("status danger")
        expect(status.attributes.get("aria-live")).toBe("polite")
        expect(connection.attributes.get("aria-describedby")?.split(" ")).toContain(connectionError.id)
        expect(username.attributes.get("aria-describedby")?.split(" ")).toContain(usernameError.id)
        connection.value = "jdbc:postgresql://localhost/db"
        username.value = "user"
        connection.trigger("input")
        username.trigger("input")
        submit.trigger("click")
        expect(status.textContent).toBe("Writing profile.")
        expect(status.className).toBe("status")
        expect(connectionError.textContent).toBe("")
        expect(usernameError.textContent).toBe("")
        expect(connection.attributes.get("aria-invalid")).toBe("false")
        expect(writes).toHaveLength(1)
        expect(writes[0].fields).toMatchObject({
            connection: { op: "set", value: "jdbc:postgresql://localhost/db" },
            username: { op: "set", value: "user" },
            password: { op: "set", value: "synthetic-secret" },
        })
        await Promise.resolve()
        expect(password.value).toBe("")
        dispose()
    })

    test("DB create requires connection and enforces UTF-8 profile size without exposing secrets", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes))
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const password = required(form, (node): boolean => node.attributes.get("aria-label") === "New Password")
        const submit = required(form, (node): boolean => node.tag === "button" && node.textContent === "Create")
        submit.trigger("click")
        expect(find(form, (node): boolean => node.textContent === "Connection is required.")).toBeDefined()
        connection.value = "sqlite:db"
        password.value = "é".repeat(32769)
        connection.trigger("input")
        password.trigger("input")
        submit.trigger("click")
        expect(password.attributes.get("aria-invalid")).toBe("true")
        expect(find(form, (node): boolean => node.textContent === "Value exceeds 65536 bytes.")).toBeDefined()
        expect(find(form, (node): boolean => node.textContent.includes(password.value))).toBeUndefined()
        password.value = "x".repeat(65500)
        password.trigger("input")
        submit.trigger("click")
        expect(find(form, (node): boolean => node.textContent === "Combined profile exceeds the storage size limit.")).toBeDefined()
        expect(writes).toHaveLength(0)
        dispose()
        expect(password.value).toBe("")
    })

    test("DB create preserves fields on consent and server invalid errors", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        const readProfiles = service.readProfiles
        let reads = 0
        service.readProfiles = async () => { reads++; return readProfiles() }
        service.writeProfile = async (request) => {
            writes.push(request)
            return { ok: false, issue: { code: "invalid" } }
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const password = required(form, (node): boolean => node.attributes.get("aria-label") === "New Password")
        connection.value = "file:database"
        password.value = "synthetic-secret"
        connection.trigger("input")
        password.trigger("input")
        const submit = required(form, (node): boolean => node.tag === "button" && node.textContent === "Create")
        submit.trigger("click")
        expect(writes).toHaveLength(0)
        expect(password.value).toBe("synthetic-secret")
        const status = required(root, (node): boolean => node.textContent === "Plaintext consent is required.")
        expect(status.className).toBe("status danger")
        required(form, (node): boolean => node.type === "checkbox").checked = true
        submit.trigger("click")
        expect(status.textContent).toBe("Writing profile.")
        expect(status.className).toBe("status")
        await Promise.resolve()
        expect(writes).toHaveLength(1)
        expect(find(root, (node): boolean => node === form)).toBeDefined()
        expect(connection.value).toBe("file:database")
        expect(password.value).toBe("synthetic-secret")
        expect(find(root, (node): boolean => node.textContent.includes("rejected as invalid"))).toBeDefined()
        expect(status.className).toBe("status danger")
        expect(reads).toBe(1)
        dispose()
        expect(password.value).toBe("")
    })

    test("REST create retains invalid request feedback without refreshing", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        const readProfiles = service.readProfiles
        let reads = 0
        service.readProfiles = async () => { reads++; return readProfiles() }
        service.writeProfile = async (request) => {
            writes.push(request)
            return { ok: false, issue: { code: "invalid" } }
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectId(root, "api")
        const form = required(root, (node): boolean => node.tag === "form")
        const authorization = required(form, (node): boolean => node.attributes.get("aria-label") === "New Authorization")
        authorization.value = "synthetic-secret"
        authorization.trigger("input")
        required(form, (node): boolean => node.type === "checkbox").checked = true
        required(form, (node): boolean => node.textContent === "Create").trigger("click")
        await Promise.resolve()
        expect(reads).toBe(1)
        expect(writes).toHaveLength(1)
        expect(authorization.value).toBe("")
        expect(required(root, (node): boolean => node.textContent === "The supplied value is invalid. Refresh before writing again.").className)
            .toBe("status danger")
        dispose()
    })

    test("profile ID validation clears error styling on valid selection", async () => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport([]))
        await dispose.settled()
        const input = selectId(root, "bad id")
        const status = required(root, (node): boolean => node.textContent === "Enter a valid profile ID.")
        expect(status.className).toBe("status danger")
        input.value = "valid_id"
        input.trigger("input")
        expect(status.textContent).toBe("")
        expect(status.className).toBe("status")
        dispose()
    })

    test("missing profile fields use validation status styling", async () => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport([]))
        await dispose.settled()
        selectId(root, "valid_id")
        const form = required(root, (node): boolean => node.tag === "form")
        required(form, (node): boolean => node.textContent === "Create").trigger("click")
        const status = required(root, (node): boolean => node.textContent.startsWith("Check profile ID, field changes, and required fields"))
        expect(status.className).toBe("status danger")
        dispose()
    })

    test("DB create scrubs secrets and refreshes on stale revision", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        service.writeProfile = async (request) => {
            writes.push(request)
            return { ok: false, issue: { code: "conflict" } }
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const password = required(form, (node): boolean => node.attributes.get("aria-label") === "New Password")
        connection.value = "mysql://localhost/db"
        password.value = "synthetic-secret"
        connection.trigger("input")
        password.trigger("input")
        required(form, (node): boolean => node.type === "checkbox").checked = true
        required(form, (node): boolean => node.tag === "button" && node.textContent === "Create").trigger("click")
        await Promise.resolve()
        await dispose.settled()
        expect(writes).toHaveLength(1)
        expect(password.value).toBe("")
        expect(find(root, (node): boolean => node === form)).toBeUndefined()
        expect(find(root, (node): boolean => node.textContent.includes("Changes conflict with a newer revision.")
            && node.textContent.includes("Profiles refreshed"))).toBeDefined()
        dispose()
    })

    test("Windows DB create failure refreshes once without retrying the write", async () => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        const initial: ProfilesSnapshot = {
            profiles: [], writable: true, issues: [], plaintextDisposition: "not-required", policy: "windows", createDestination: "windows",
            providers: [{ provider: "windows", supported: true, writable: true, issues: [] }],
        }
        let reads = 0
        let resolveRefresh!: (result: Awaited<ReturnType<AutoChamberTransport["readProfiles"]>>) => void
        service.readProfiles = () => {
            if (++reads === 1) return Promise.resolve({ ok: true, value: initial })
            return new Promise((resolve): void => { resolveRefresh = resolve })
        }
        service.writeProfile = async (request) => {
            writes.push(request)
            return { ok: false, issue: { code: "unavailable" } }
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        const password = required(form, (node): boolean => node.attributes.get("aria-label") === "New Password")
        connection.value = "mysql://localhost/db"
        password.value = "synthetic-secret"
        connection.trigger("input")
        password.trigger("input")
        required(form, (node): boolean => node.textContent === "Create").trigger("click")
        await Promise.resolve()
        expect(reads).toBe(2)
        expect(writes).toHaveLength(1)
        expect(password.value).toBe("")
        expect(find(root, (node): boolean => node.textContent === "Refreshing profiles.")).toBeDefined()
        resolveRefresh({ ok: true, value: { ...initial, profiles: [{
            kind: "db", id: "DATABASE", provider: "windows", revision: "new-revision", writable: true, issues: [],
            fields: { connection: true, username: false, password: true },
        }] } })
        await dispose.settled()
        expect(reads).toBe(2)
        expect(writes).toHaveLength(1)
        expect(find(root, (node): boolean => node.tag === "option" && node.value === "DATABASE")).toBeDefined()
        expect(find(root, (node): boolean => node.textContent.includes("Profile creation could not be confirmed.")
            && node.textContent.includes("This item is unavailable.") && node.textContent.includes("Profiles refreshed"))).toBeDefined()
        expect(find(root, (node): boolean => node.textContent.includes("Refresh before writing again."))).toBeUndefined()
        dispose()
    })

    test.each(["failed", "thrown"])("reports create and refresh failures when %s", async (failure) => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const service = transport(writes)
        const readProfiles = service.readProfiles
        let reads = 0
        service.readProfiles = async () => {
            if (++reads === 1) return readProfiles()
            if (failure === "thrown") throw new Error("synthetic refresh failure")
            return { ok: false, issue: { code: "provider-denied" } }
        }
        service.writeProfile = async (request) => {
            writes.push(request)
            if (failure === "thrown") throw new Error("synthetic write failure")
            return { ok: false, issue: { code: "unavailable" } }
        }
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service)
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const connection = required(form, (node): boolean => node.attributes.get("aria-label") === "New Connection")
        connection.value = "file:database"
        connection.trigger("input")
        required(form, (node): boolean => node.type === "checkbox").checked = true
        required(form, (node): boolean => node.textContent === "Create").trigger("click")
        await Promise.resolve()
        await dispose.settled()
        const status = required(root, (node): boolean => node.textContent.includes("Profile creation could not be confirmed."))
        expect(status.textContent).toContain(failure === "thrown" ? "The operation failed." : "This item is unavailable.")
        expect(status.textContent).toContain("Profile refresh failed.")
        expect(status.textContent).toContain(failure === "thrown" ? "The operation failed." : "Access to the credential provider was denied.")
        expect(status.textContent).toContain("Refresh before writing again.")
        expect(reads).toBe(2)
        expect(writes).toHaveLength(1)
        expect(find(root, (node): boolean => node.tag === "form")).toBeUndefined()
        dispose()
    })

    test("DB help uses input-associated focusable tooltips instead of static paragraphs", async () => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport([]))
        await dispose.settled()
        selectKind(root, "db")
        selectId(root, "database")
        const form = required(root, (node): boolean => node.tag === "form")
        const tooltips = findAll(form, (node): boolean => node.attributes.get("role") === "tooltip")
        expect(tooltips).toHaveLength(2)
        for (const [label, tooltip] of [["Connection", tooltips[0]], ["Password", tooltips[1]]] as const) {
            const input = required(form, (node): boolean => node.attributes.get("aria-label") === `New ${label}`)
            expect(input.attributes.get("aria-describedby")?.split(" ")).toContain(tooltip.id)
            input.trigger("focus")
            expect(tooltip.hidden).toBe(false)
        }
        expect(find(form, (node): boolean => node.tag === "p" && node.textContent.includes("Use database tools"))).toBeUndefined()
        expect(find(form, (node): boolean => node.tag === "p" && node.textContent.includes("Stored connection and username"))).toBeUndefined()
        dispose()
    })

    test.each([false, true])("requires plaintext consent before explicit write; failure=%s", async (fail) => {
        const writes: Parameters<AutoChamberTransport["writeProfile"]>[0][] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, transport(writes, fail))
        await Promise.resolve()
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
        submit.trigger("click")
        expect(writes).toHaveLength(0)
        expect(secret.value).toBe("")
        expect(find(root, (node): boolean => node.textContent === "Plaintext consent is required; entered values were cleared.")?.className).toBe("status danger")
        secret.value = "synthetic-secret"
        checks[0].checked = true
        submit.trigger("click")
        expect(writes).toHaveLength(1)
        expect(writes[0]).toMatchObject({ provider: "text", expectedPolicy: "text", plaintextConsent: true,
            fields: { authorization: { op: "set", value: "synthetic-secret" } } })
        expect(secret.value).toBe("")
        await Promise.resolve()
        await dispose.settled()
        if (fail) expect(find(root, (node): boolean => node.textContent.includes("Profile creation could not be confirmed.")
            && node.textContent.includes("Profiles refreshed"))).toBeDefined()
        expect(writes).toHaveLength(1)
        dispose()
    })
})

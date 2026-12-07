import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import * as guestActions from "./guest-actions.js"
import { mountProfiles } from "./profiles-view.js"
import type { AutoChamberTransport, ProfileDelete, ProfileKind, ProfilesSnapshot, ProfileWrite } from "./transport.js"

class FakeElement {
    constructor(readonly tag: string = "") {}
    textContent = ""
    className = ""
    type = ""
    value = ""
    placeholder = ""
    id = ""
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
    replaceChildren(...children: FakeElement[]): void { this.children = []; this.append(...children) }
    remove(): void {
        if (this.parent) this.parent.children = this.parent.children.filter((child): boolean => child !== this)
    }
    focus(): void {}
    setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
    addEventListener(name: string, listener: (event: Event) => void): void { this.listeners.set(name, listener) }
    trigger(name: string): void {
        this.listeners.get(name)?.({ target: this, preventDefault: (): void => {} } as unknown as Event)
    }
}

function all(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement[] {
    return [...(matches(node) ? [node] : []), ...node.children.flatMap((child): FakeElement[] => all(child, matches))]
}

function required(node: FakeElement, matches: (node: FakeElement) => boolean): FakeElement {
    const result = all(node, matches)[0]
    if (!result) throw new Error("Synthetic control unavailable")
    return result
}

function control(root: FakeElement, label: string): FakeElement {
    return required(root, (node): boolean => node.attributes.get("aria-label") === label)
}

describe("credential profile autocomplete", (): void => {
    const originals = new Map<string, PropertyDescriptor | undefined>()
    let actionSpy: ReturnType<typeof spyOn>

    beforeEach((): void => {
        const globals: Record<string, unknown> = {
            document: {
                getElementById: (): null => null,
                createElement: (tag: string): FakeElement => new FakeElement(tag),
                createTextNode: (text: string): FakeElement => { const node = new FakeElement(); node.textContent = text; return node },
            },
            window: { addEventListener: (): void => {}, removeEventListener: (): void => {} },
            HTMLInputElement: FakeElement,
        }
        for (const [name, value] of Object.entries(globals)) {
            originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
            Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
        }
        actionSpy = spyOn(guestActions, "mountGuestAction").mockImplementation((root, props) => {
            const button = new FakeElement("button")
            button.textContent = props.label
            button.addEventListener("click", (): void => props.onPress())
            ;(root as unknown as FakeElement).append(button)
            return { update(): void {}, dispose(): void { button.remove() } }
        })
    })

    afterEach((): void => {
        actionSpy.mockRestore()
        for (const [name, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor)
            else Reflect.deleteProperty(globalThis, name)
        }
        originals.clear()
    })

    function service(snapshot: ProfilesSnapshot, writes: ProfileWrite[]): AutoChamberTransport {
        return {
            readSettings: async () => ({ ok: true, value: { scopes: [] } }),
            writeSetting: async () => ({ ok: true, value: undefined }),
            readProfiles: async () => ({ ok: true, value: snapshot }),
            writeProfile: async (request) => { writes.push(request); return { ok: true, value: undefined } },
        }
    }

    const profiles: ProfilesSnapshot["profiles"] = [
        { kind: "rest", id: "API", provider: "text", writable: true, revision: "rest-rev", issues: [],
            fields: { authorization: true, username: false, password: false } },
        { kind: "ssh", id: "MY_SERVER", provider: "text", writable: true, revision: "ssh-rev", issues: [],
            fields: { host: true, username: false, port: false, keyfile: false, agent: true, password: true, keypass: false },
            values: { host: "example.test", agent: "agent" } },
        { kind: "db", id: "DATA", provider: "text", writable: true, revision: "db-rev", issues: [],
            fields: { connection: true, username: true, password: true },
            values: { connection: "postgres://localhost/example", username: "operator" } },
    ]
    const snapshot: ProfilesSnapshot = {
        policy: "auto", createDestination: "text", profiles, writable: true, issues: [], plaintextDisposition: "unknown",
        providers: [{ provider: "text", supported: true, writable: true, issues: [] }],
    }

    function choose(root: FakeElement, kind: ProfileKind, id: string): void {
        const kinds = control(root, "Profile kind")
        kinds.value = kind
        kinds.trigger("change")
        const input = control(root, "Profile ID")
        input.value = id
        input.trigger("input")
    }

    test.each([
        { kind: "rest" as const, id: "API", revision: "rest-rev" },
        { kind: "ssh" as const, id: "MY_SERVER", revision: "ssh-rev" },
        { kind: "db" as const, id: "DATA", revision: "db-rev" },
    ])("confirms $kind deletion and refreshes without deleting other profiles", async ({ kind, id, revision }): Promise<void> => {
        const root = new FakeElement()
        const deleted: ProfileDelete[] = []
        let current = snapshot
        let reads = 0
        const transport = service(snapshot, [])
        transport.readProfiles = async () => { reads++; return { ok: true, value: current } }
        transport.deleteProfile = async (request) => {
            deleted.push(request)
            current = { ...current, profiles: current.profiles.filter((row): boolean => row.kind !== request.kind || row.id !== request.id) }
            return { ok: true, value: undefined }
        }
        const dispose = mountProfiles(root as unknown as HTMLElement, transport)
        await dispose.settled()
        choose(root, kind, id)
        const update = required(root, (node): boolean => node.textContent === "Update")
        const del = required(root, (node): boolean => node.textContent === "Delete")
        expect(del.parent).toBe(update.parent)
        del.trigger("click")
        required(root, (node): boolean => node.textContent === "Cancel delete").trigger("click")
        expect(deleted).toHaveLength(0)
        del.trigger("click")
        required(root, (node): boolean => node.textContent === "Confirm delete").trigger("click")
        await Promise.resolve()
        await Promise.resolve()
        await dispose.settled()
        expect(deleted).toEqual([{ kind, id, provider: "text", revision, confirmed: true }])
        expect(reads).toBe(2)
        expect(current.profiles).toHaveLength(2)
        dispose()
    })

    test("shows a safe deletion failure", async (): Promise<void> => {
        const root = new FakeElement()
        const transport = service(snapshot, [])
        transport.deleteProfile = async () => ({ ok: false, issue: { code: "failed" } })
        const dispose = mountProfiles(root as unknown as HTMLElement, transport)
        await dispose.settled()
        choose(root, "db", "DATA")
        required(root, (node): boolean => node.textContent === "Delete").trigger("click")
        required(root, (node): boolean => node.textContent === "Confirm delete").trigger("click")
        await Promise.resolve()
        expect(required(root, (node): boolean => node.textContent === "The operation failed. Refresh before writing again.")).toBeDefined()
        dispose()
    })

    test("shows Windows SSH non-secret values while masking secrets and preserving operations", async (): Promise<void> => {
        const writes: ProfileWrite[] = []
        const root = new FakeElement()
        const current: ProfilesSnapshot = {
            ...snapshot, policy: "windows", createDestination: "windows",
            providers: [{ provider: "windows", supported: true, writable: true, issues: [] }],
            profiles: [{
                kind: "ssh", id: "SERVER", provider: "windows", writable: true, revision: "rev", issues: [],
                fields: { host: true, username: true, port: true, keyfile: true, agent: true, password: true, keypass: true },
                values: { host: "server.example.test", username: "operator", port: "2222", keyfile: "/keys/id", agent: "agent" },
            }],
        }
        const dispose = mountProfiles(root as unknown as HTMLElement, service(current, writes))
        await dispose.settled()
        choose(root, "ssh", "server")
        for (const [field, value] of [["Host", "server.example.test"], ["Username", "operator"], ["Port", "2222"],
            ["Keyfile", "/keys/id"], ["Agent", "agent"]]) expect(control(root, `New ${field}`).value).toBe(value)
        for (const field of ["Password", "Key passphrase"]) {
            const input = control(root, `New ${field}`)
            expect(input.type).toBe("password")
            expect(input.value).toBe("")
            expect(input.placeholder).toContain("configured; unchanged")
        }
        const host = control(root, "New Host")
        const action = control(root, "Action for Host")
        action.value = "clear"
        action.trigger("change")
        expect(host.value).toBe("")
        action.value = "keep"
        action.trigger("change")
        expect(host.value).toBe("server.example.test")
        action.value = "set"
        action.trigger("change")
        host.value = "updated.example.test"
        required(root, (node): boolean => node.tag === "form").trigger("submit")
        expect(writes[0]).toMatchObject({ kind: "ssh", fields: {
            host: { op: "set", value: "updated.example.test" }, password: { op: "keep" }, keypass: { op: "keep" },
        } })
        dispose()
    })

    test("shows DB connection and username, masks password, and updates without write confirmation", async (): Promise<void> => {
        const writes: ProfileWrite[] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, writes))
        await dispose.settled()
        choose(root, "db", "data")
        const form = required(root, (node): boolean => node.tag === "form")
        expect(all(form, (node): boolean => node.textContent === "Confirm this profile write.")).toHaveLength(0)
        expect(all(form, (node): boolean => node.type === "checkbox")).toHaveLength(1)
        const connection = control(root, "New Connection")
        expect(connection.value).toBe("postgres://localhost/example")
        expect(connection.type).toBe("text")
        expect(control(root, "New Username").value).toBe("operator")
        const password = control(root, "New Password")
        expect(password.type).toBe("password")
        expect(password.value).toBe("")
        const action = control(root, "Action for Connection")
        action.value = "clear"
        action.trigger("change")
        expect(connection.value).toBe("")
        action.value = "keep"
        action.trigger("change")
        expect(connection.value).toBe("postgres://localhost/example")
        action.value = "set"
        action.trigger("change")
        connection.value = "postgres://localhost/updated"
        all(form, (node): boolean => node.type === "checkbox")[0].checked = true
        form.trigger("submit")
        expect(writes[0]).toMatchObject({ kind: "db", mode: "update", fields: {
            connection: { op: "set", value: "postgres://localhost/updated" },
            username: { op: "keep" }, password: { op: "keep" },
        } })
        dispose()
    })

    test.each(["0", "65536", "2e2", "22.5", "-1", " 22", "abc"])(
        "rejects invalid SSH port %s before writing", async (port): Promise<void> => {
            const writes: ProfileWrite[] = []
            const root = new FakeElement()
            const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, writes))
            await dispose.settled()
            choose(root, "ssh", "my-server")
            const action = control(root, "Action for Port")
            action.value = "set"
            action.trigger("change")
            control(root, "New Port").value = port
            const form = required(root, (node): boolean => node.tag === "form")
            all(form, (node): boolean => node.type === "checkbox")[0].checked = true
            form.trigger("submit")
            expect(writes).toHaveLength(0)
            dispose()
        },
    )

    test.each([
        { kind: "rest" as const, id: "api", secret: "Authorization", revision: "rest-rev" },
        { kind: "ssh" as const, id: "my-server", secret: "Password", revision: "ssh-rev" },
        { kind: "db" as const, id: "data", secret: "Password", revision: "db-rev" },
    ])("loads metadata only and keeps stored values for $kind", async ({ kind, id, secret, revision }): Promise<void> => {
        const writes: ProfileWrite[] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, writes))
        await dispose.settled()
        choose(root, kind, id)
        const input = control(root, `New ${secret}`)
        expect(input.value).toBe("")
        expect(input.placeholder).toContain("configured; unchanged")
        expect(input.type).toBe(kind === "rest" ? "text" : "password")
        expect(input.disabled).toBe(true)
        const action = control(root, `Action for ${secret}`)
        action.value = "set"
        action.trigger("change")
        input.value = "synthetic-new"
        const form = required(root, (node): boolean => node.tag === "form")
        const checks = all(form, (node): boolean => node.type === "checkbox")
        checks[0].checked = true
        expect(checks).toHaveLength(1)
        expect(all(form, (node): boolean => node.textContent === "Confirm this profile write.")).toHaveLength(0)
        form.trigger("submit")
        expect(writes[0]).toMatchObject({ mode: "update", revision, provider: "text", plaintextConsent: true })
        expect(input.value).toBe("")
        dispose()
    })

    test("shares one ID selector, lists only IDs, and scrubs on switching", async (): Promise<void> => {
        const root = new FakeElement()
        const actions = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, []), undefined, undefined, undefined, undefined, actions as unknown as HTMLElement)
        await dispose.settled()
        expect(actions.children.map((item): string => item.textContent)).toEqual(["Create REST profile", "Create SSH profile", "Create DB profile"])
        expect(all(root, (node): boolean => node.tag === "ul")).toHaveLength(0)
        expect(all(root, (node): boolean => /^(REST|SSH|DB) profiles$/.test(node.textContent))).toHaveLength(0)
        expect(control(root, "Profile ID").attributes.get("list")).toBe("credential-profile-ids")
        expect(required(root, (node): boolean => node.tag === "datalist").children.map((node): string => node.value)).toEqual(["API"])
        choose(root, "rest", "api")
        const form = required(root, (node): boolean => node.tag === "form")
        expect(all(form, (node): boolean => node.tag === "select").every(
            (node): boolean => node.attributes.get("aria-label")?.startsWith("Action for ") === true,
        )).toBe(true)
        const secret = control(root, "New Authorization")
        control(root, "Action for Authorization").value = "set"
        secret.value = "synthetic-private"
        const id = control(root, "Profile ID")
        id.value = "new_id"
        id.trigger("input")
        expect(secret.value).toBe("")
        expect(control(root, "New Authorization").value).toBe("")
        expect(required(root, (node): boolean => node.tag === "legend" && node.textContent === "Create REST profile")).toBeDefined()
        dispose()
    })

    test("requires text consent when updating an existing profile", async (): Promise<void> => {
        const writes: ProfileWrite[] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, writes))
        await dispose.settled()
        choose(root, "rest", "api")
        const input = control(root, "New Authorization")
        const action = control(root, "Action for Authorization")
        action.value = "set"
        action.trigger("change")
        input.value = "synthetic"
        const form = required(root, (node): boolean => node.tag === "form")
        form.trigger("submit")
        expect(writes).toHaveLength(0)
        expect(input.value).toBe("")
        dispose()
    })

    test("allows writable existing selection when no create destination exists", async (): Promise<void> => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service({ ...snapshot, createDestination: undefined }, []))
        await dispose.settled()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        choose(root, "rest", "api")
        expect(required(root, (node): boolean => node.textContent === "Update REST profile")).toBeDefined()
        dispose()
    })

    test("keeps a successful profile refresh when catalog notification fails", async (): Promise<void> => {
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, []), undefined, undefined, undefined, undefined, undefined,
            (): never => { throw new Error("synthetic notification failure") })
        expect(await dispose.settled()).toBe("success")
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(false)
        dispose()
    })

    test("invalidates prior capability metadata when profile refresh fails", async (): Promise<void> => {
        const root = new FakeElement()
        const transport = service(snapshot, [])
        let reads = 0
        transport.readProfiles = async () => ++reads === 1 ? { ok: true, value: snapshot }
            : { ok: false, issue: { code: "provider-denied" } }
        const notifications: (ProfilesSnapshot | undefined)[] = []
        const dispose = mountProfiles(root as unknown as HTMLElement, transport, undefined, undefined, undefined, undefined, undefined,
            (value): void => { notifications.push(value) })
        expect(await dispose.settled()).toBe("success")
        expect(await dispose.refresh()).toBe("failed")
        expect(notifications).toEqual([snapshot, undefined])
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        expect(required(root, (node): boolean => node.textContent === "Access to the credential provider was denied.")).toBeDefined()
        dispose()
    })

    test("shows a read-only reason and presence without opening an editor for a locked profile", async (): Promise<void> => {
        const root = new FakeElement()
        const locked: ProfilesSnapshot = { ...snapshot, profiles: [{ ...profiles[0], writable: false }] }
        const dispose = mountProfiles(root as unknown as HTMLElement, service(locked, []))
        await dispose.settled()
        choose(root, "rest", "api")
        expect(all(root, (node): boolean => node.tag === "form")).toHaveLength(0)
        expect(required(root, (node): boolean => node.textContent.includes("Updating is unavailable."))).toBeDefined()
        expect(required(root, (node): boolean => node.textContent === "Authorization: Configured")).toBeDefined()
        dispose()
    })

    test.each([
        { policy: "windows" as const, destination: "windows" as const, status: "windows: available for writing" },
        { policy: "text" as const, destination: "text" as const, status: "text: available for writing" },
        { policy: "linux" as const, destination: undefined, status: "linux: read-only" },
        { policy: "auto" as const, destination: "text" as const, status: "text: available for writing" },
        { policy: "auto" as const, destination: undefined, status: "Create destination unavailable or unknown." },
    ])("shows only the selected provider status for $policy", async ({ policy, destination, status }): Promise<void> => {
        const root = new FakeElement()
        const current: ProfilesSnapshot = { ...snapshot, policy, createDestination: destination, providers: [
            { provider: "windows", supported: true, writable: true, issues: [] },
            { provider: "linux", supported: true, writable: false, issues: [] },
            { provider: "text", supported: true, writable: true, issues: [] },
        ] }
        const dispose = mountProfiles(root as unknown as HTMLElement, service(current, []))
        await dispose.settled()
        expect(required(root, (node): boolean => node.textContent === status)).toBeDefined()
        const statuses = all(root, (node): boolean => /^(windows|linux|text): (available|unavailable|read-only)/.test(node.textContent))
        expect(statuses.length).toBe(destination === undefined && policy === "auto" ? 0 : 1)
        dispose()
    })

    test.each([
        { supported: true, status: "windows: unavailable for writing" },
        { supported: false, status: "windows: unsupported on this host" },
    ])("distinguishes unsupported from unavailable native storage", async ({ supported, status }): Promise<void> => {
        const root = new FakeElement()
        const current: ProfilesSnapshot = { ...snapshot, policy: "windows", createDestination: undefined,
            providers: [{ provider: "windows", supported, writable: false, issues: [] }] }
        const dispose = mountProfiles(root as unknown as HTMLElement, service(current, []))
        await dispose.settled()
        expect(required(root, (node): boolean => node.textContent === status)).toBeDefined()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        dispose()
    })

    test.each([undefined, null, "true", false])(
        "does not enable profiles with unknown or unsupported platform capability: %s", async (supported): Promise<void> => {
            const root = new FakeElement()
            const current: ProfilesSnapshot = {
                ...snapshot, policy: "windows", createDestination: "windows",
                providers: [{ provider: "windows", supported: supported as boolean | undefined, writable: true, issues: [] }],
                profiles: [{ ...profiles[0], provider: "windows" }],
            }
            const dispose = mountProfiles(root as unknown as HTMLElement, service(current, []))
            await dispose.settled()
            expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
            choose(root, "rest", "api")
            expect(all(root, (node): boolean => node.tag === "form")).toHaveLength(0)
            dispose()
        },
    )

    test("does not infer platform support from a legacy resolved provider", async (): Promise<void> => {
        const root = new FakeElement()
        const current: ProfilesSnapshot = { ...snapshot, policy: "windows", createDestination: "windows",
            providers: undefined, resolvedProvider: "windows", plaintextDisposition: "not-required" }
        const dispose = mountProfiles(root as unknown as HTMLElement, service(current, []))
        await dispose.settled()
        expect(required(root, (node): boolean => node.textContent === "Create REST profile").disabled).toBe(true)
        dispose()
    })

    test.each([
        { kind: "rest" as const, fields: ["Authorization"] },
        { kind: "ssh" as const, fields: ["Host", "Agent"] },
        { kind: "db" as const, fields: ["Connection"] },
    ])("requires text consent but no write confirmation when creating $kind", async ({ kind, fields }): Promise<void> => {
        const writes: ProfileWrite[] = []
        const root = new FakeElement()
        const dispose = mountProfiles(root as unknown as HTMLElement, service(snapshot, writes))
        await dispose.settled()
        choose(root, kind, "new_id")
        const form = required(root, (node): boolean => node.tag === "form")
        expect(required(form, (node): boolean => node.textContent === "Create destination: text")).toBeDefined()
        const checks = all(form, (node): boolean => node.type === "checkbox")
        expect(checks).toHaveLength(1)
        expect(all(form, (node): boolean => node.textContent === "Confirm this profile write.")).toHaveLength(0)
        for (const field of fields) {
            const input = control(form, `New ${field}`)
            expect(input.type).toBe("text")
            expect(input.disabled).toBe(false)
            input.value = "synthetic-value"
            input.trigger("input")
        }
        form.trigger("submit")
        expect(writes).toHaveLength(0)
        for (const field of fields) {
            const input = control(form, `New ${field}`)
            input.value = "synthetic-value"
            input.trigger("input")
        }
        checks[0].checked = true
        form.trigger("submit")
        expect(writes[0]).toMatchObject({ kind, id: "NEW_ID", mode: "create", provider: "text",
            expectedPolicy: "auto", plaintextConsent: true })
        dispose()
    })
})

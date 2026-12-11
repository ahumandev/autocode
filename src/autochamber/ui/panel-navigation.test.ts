import { describe, expect, test } from "bun:test"
import { mountPanelNavigation, PANEL_NARROW_QUERY } from "./panel-navigation.js"

type KeyEvent = {
    key: string
    altKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    shiftKey?: boolean
    preventDefault(): void
}

class FakeElement {
    hidden = false
    dataset: Record<string, string> = {}
    attributes = new Map<string, string>()
    children: FakeElement[] = []
    parent?: FakeElement
    value = ""
    text = ""
    listeners = new Map<string, Set<(event: KeyEvent) => void>>()

    constructor(readonly ownerDocument: { activeElement: FakeElement | null }) {}
    get textContent(): string { return this.text + this.children.map((child): string => child.textContent).join("") }
    set textContent(value: string) { this.text = value; this.children = [] }
    append(...children: FakeElement[]): void {
        for (const child of children) child.parent = this
        this.children.push(...children)
    }
    contains(node: FakeElement | null): boolean {
        return this === node || this.children.some((child): boolean => child.contains(node))
    }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
    removeAttribute(name: string): void { this.attributes.delete(name) }
    remove(): void {
        if (this.parent) this.parent.children = this.parent.children.filter((child): boolean => child !== this)
        this.parent = undefined
    }
    cloneNode(deep: boolean): FakeElement {
        const clone = new FakeElement(this.ownerDocument)
        clone.text = this.text
        clone.attributes = new Map(this.attributes)
        if (deep) clone.append(...this.children.map((child): FakeElement => child.cloneNode(true)))
        return clone
    }
    querySelectorAll(selector: string): FakeElement[] {
        if (selector !== '[aria-hidden="true"]') return []
        return this.children.flatMap((child): FakeElement[] => [
            ...(child.attributes.get("aria-hidden") === "true" ? [child] : []),
            ...child.querySelectorAll(selector),
        ])
    }
    addEventListener(name: string, listener: (event: KeyEvent) => void): void {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set())
        this.listeners.get(name)?.add(listener)
    }
    removeEventListener(name: string, listener: (event: KeyEvent) => void): void { this.listeners.get(name)?.delete(listener) }
    focus(): void { this.ownerDocument.activeElement = this }
    click(): void { this.dispatch("click", { key: "", preventDefault: (): void => {} }) }
    key(key: string, modifiers: Partial<KeyEvent> = {}): boolean {
        let prevented = false
        this.dispatch("keydown", { ...modifiers, key, preventDefault: (): void => { prevented = true } })
        return prevented
    }
    private dispatch(name: string, event: KeyEvent): void {
        for (const listener of this.listeners.get(name) ?? []) listener(event)
    }
}

class FakeMedia {
    listeners = new Set<() => void>()
    constructor(public matches: boolean) {}
    addEventListener(name: string, listener: () => void): void { if (name === "change") this.listeners.add(listener) }
    removeEventListener(name: string, listener: () => void): void { if (name === "change") this.listeners.delete(listener) }
    change(matches: boolean): void {
        this.matches = matches
        for (const listener of this.listeners) listener()
    }
}

const labels = ["Settings", "Model profiles", "Credentials", "Permissions"]

function fixture(narrow = false, count = 4, initialFocusOutside = false): {
    doc: { activeElement: FakeElement | null }; shell: FakeElement; menu: FakeElement; detail: FakeElement
    back: FakeElement; title: FakeElement; buttons: FakeElement[]; panels: FakeElement[]; inputs: FakeElement[]
    external: FakeElement; media: FakeMedia; dispose: () => void
} {
    const doc: { activeElement: FakeElement | null } = { activeElement: null }
    const external = new FakeElement(doc)
    if (initialFocusOutside) external.focus()
    const shell = new FakeElement(doc)
    const menu = new FakeElement(doc)
    const detail = new FakeElement(doc)
    const back = new FakeElement(doc)
    const title = new FakeElement(doc)
    const buttons = labels.slice(0, count).map((label): FakeElement => {
        const button = new FakeElement(doc)
        const icon = new FakeElement(doc)
        icon.text = "icon"
        icon.setAttribute("aria-hidden", "true")
        const text = new FakeElement(doc)
        text.text = ` ${label}`
        button.append(icon, text)
        return button
    })
    const panels = buttons.map((): FakeElement => new FakeElement(doc))
    const inputs = panels.map((panel): FakeElement => {
        const input = new FakeElement(doc)
        panel.append(input)
        return input
    })
    menu.append(...buttons)
    detail.append(back, title, ...panels)
    shell.append(menu, detail)
    const media = new FakeMedia(narrow)
    const dispose = mountPanelNavigation({
        shell, menu, detail, back, title,
        pages: buttons.map((button, index) => ({ button, panel: panels[index] })),
    } as unknown as Parameters<typeof mountPanelNavigation>[0], media as unknown as MediaQueryList)
    return { doc, shell, menu, detail, back, title, buttons, panels, inputs, external, media, dispose }
}

function expectSelection(view: ReturnType<typeof fixture>, selected: number): void {
    expect(view.title.textContent).toBe(labels[selected])
    expect(view.buttons.map((button): string | undefined => button.attributes.get("aria-current")))
        .toEqual(view.buttons.map((_, index): string | undefined => index === selected ? "page" : undefined))
    expect(view.panels.map((panel): boolean => panel.hidden))
        .toEqual(view.panels.map((_, index): boolean => index !== selected))
}

describe("grouped panel navigation", () => {
    test("declares ordered groups, native buttons, associated panels and detail heading", async () => {
        const html = await Bun.file(new URL("./index.html", import.meta.url)).text()
        const menu = html.match(/<nav id="panel-menu"[\s\S]*?<\/nav>/)?.[0]
        expect(menu).toBeDefined()
        const groups = [...(menu ?? "").matchAll(/<div class="panel-menu-group">([\s\S]*?)<\/div>/g)]
        expect(groups.map((group): { heading: string | undefined; items: string[] } => ({
            heading: group[1].match(/<h2>(.*?)<\/h2>/)?.[1],
            items: [...group[1].matchAll(/id="nav-([^"]+)"/g)].map((match): string => match[1]),
        }))).toEqual([
            { heading: "Configuration", items: ["settings", "models"] },
            { heading: "Access", items: ["credentials", "permissions"] },
        ])
        const controls: string[] = []
        for (const [id, icon, label] of [
            ["settings", "⚙️", "Settings"], ["models", "🧠", "Model profiles"],
            ["credentials", "🔑", "Credentials"], ["permissions", "🛡️", "Permissions"],
        ]) {
            expect(menu).toMatch(new RegExp(`<button type="button" id="nav-${id}" aria-controls="panel-${id}"[^>]*><span aria-hidden="true">${icon}</span> ${label}</button>`))
            const matches = [...html.matchAll(new RegExp(`id="panel-${id}"(?=[\\s>])`, "g"))]
            expect(matches).toHaveLength(1)
            controls.push(`panel-${id}`)
        }
        expect(new Set(controls).size).toBe(4)
        expect(html).toContain('id="panel-details" class="panel-details" aria-labelledby="panel-detail-title"')
        expect(html).toContain('<h2 id="panel-detail-title" tabindex="-1">Settings</h2>')
        expect(html).toContain('id="panel-back" class="panel-back" type="button" aria-controls="panel-menu" hidden')
        expect(html).toMatch(/<header id="status-header"[\s\S]*?<div id="settings-root">[\s\S]*?<\/header>\s*<div id="panel-navigation"/)
        expect(html).not.toMatch(/role="(?:tab|tablist|tabpanel)"|aria-selected=/)
        expect(menu).not.toMatch(/tabindex=/)
    })

    test("styles split and staged layouts, hidden elements, current item and visible focus", async () => {
        const css = await Bun.file(new URL("./styles.css", import.meta.url)).text()
        expect(css).toMatch(/\.panel-navigation\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(9rem, 16rem\) minmax\(0, 1fr\);/)
        expect(css).toMatch(/\.panel-navigation\[data-layout="narrow"\]\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/)
        expect(css).toMatch(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/)
        expect(css).toMatch(/\.panel-menu button\[aria-current="page"\]\s*\{[^}]*border-color:[^;]+;/)
        expect(css).toMatch(/\.configuration-actions\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto;/)
        expect(css).toMatch(/\.configuration-sources\s*\{[^}]*overflow-wrap:\s*anywhere;/)
        expect(css).toMatch(/:focus-visible[^{]*\{[^}]*outline:/)
        expect(PANEL_NARROW_QUERY).toBe("(max-width: 48rem)")
        const main = await Bun.file(new URL("./main.ts", import.meta.url)).text()
        expect(main).toContain("window.matchMedia(PANEL_NARROW_QUERY)")
    })

    test("wide selection retains values and rescues focus only from the previous panel", () => {
        const view = fixture()
        expect(view.shell.dataset.layout).toBe("wide")
        expect(view.menu.hidden).toBe(false)
        expect(view.detail.hidden).toBe(false)
        expect(view.back.hidden).toBe(true)
        expectSelection(view, 0)
        view.inputs[0].value = "settings draft"
        view.inputs[2].value = "private editor input"
        for (const index of [1, 2, 3, 0]) {
            const previous = index === 0 ? 3 : index - 1
            view.inputs[previous].focus()
            view.buttons[index].click()
            expectSelection(view, index)
            expect(view.doc.activeElement).toBe(view.buttons[index])
            expect(view.inputs[0].value).toBe("settings draft")
            expect(view.inputs[2].value).toBe("private editor input")
        }
        const external = new FakeElement(view.doc)
        external.focus()
        view.buttons[2].click()
        expect(view.doc.activeElement).toBe(external)
        view.dispose()
    })

    test("keyboard navigation moves focus across groups without selecting or simulating native activation", () => {
        const view = fixture(false, 4, true)
        expect(view.doc.activeElement).toBe(view.external)
        expectSelection(view, 0)
        for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]) {
            expect(view.external.key(key)).toBe(false)
            expect(view.doc.activeElement).toBe(view.external)
            expectSelection(view, 0)
        }
        for (const [start, key, end] of [
            [0, "ArrowUp", 3], [0, "ArrowLeft", 3], [3, "ArrowDown", 0], [3, "ArrowRight", 0],
            [1, "ArrowDown", 2], [2, "ArrowUp", 1], [2, "Home", 0], [1, "End", 3],
        ] as const) {
            view.buttons[start].focus()
            expect(view.buttons[start].key(key)).toBe(true)
            expect(view.doc.activeElement).toBe(view.buttons[end])
            expectSelection(view, 0)
        }
        view.buttons[1].focus()
        for (const key of ["Tab", "Enter", " ", "Escape"]) {
            expect(view.buttons[1].key(key)).toBe(false)
            expect(view.doc.activeElement).toBe(view.buttons[1])
            expectSelection(view, 0)
        }
        for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"] as const) {
            for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]) {
                expect(view.buttons[1].key(key, { [modifier]: true })).toBe(false)
                expect(view.doc.activeElement).toBe(view.buttons[1])
                expectSelection(view, 0)
            }
        }
        view.buttons[1].click()
        expectSelection(view, 1)
        view.dispose()
    })

    test("narrow routes focus the title and Back restores selected button and values", () => {
        const view = fixture(true)
        expect(view.shell.dataset.layout).toBe("narrow")
        expect(view.menu.hidden).toBe(false)
        expect(view.detail.hidden).toBe(true)
        expect(view.back.hidden).toBe(true)
        expectSelection(view, 0)
        view.inputs[0].value = "draft"
        view.inputs[2].value = "private"
        for (let index = 0; index < view.buttons.length; index++) {
            view.buttons[index].click()
            expect(view.menu.hidden).toBe(true)
            expect(view.detail.hidden).toBe(false)
            expect(view.back.hidden).toBe(false)
            expectSelection(view, index)
            expect(view.doc.activeElement).toBe(view.title)
            view.back.click()
            expect(view.menu.hidden).toBe(false)
            expect(view.detail.hidden).toBe(true)
            expect(view.back.hidden).toBe(true)
            expect(view.doc.activeElement).toBe(view.buttons[index])
            expectSelection(view, index)
            expect(view.inputs[0].value).toBe("draft")
            expect(view.inputs[2].value).toBe("private")
        }
        view.dispose()
    })

    test("resize preserves focused stage and redirects Back only when widening", () => {
        const view = fixture()
        const external = new FakeElement(view.doc)
        view.buttons[2].click()
        view.inputs[2].value = "draft"
        view.inputs[2].focus()
        view.media.change(true)
        expect(view.menu.hidden).toBe(true)
        expect(view.detail.hidden).toBe(false)
        expect(view.doc.activeElement).toBe(view.inputs[2])
        expectSelection(view, 2)
        view.media.change(false)
        expect(view.doc.activeElement).toBe(view.inputs[2])
        view.buttons[1].focus()
        view.media.change(true)
        expect(view.menu.hidden).toBe(false)
        expect(view.detail.hidden).toBe(true)
        expect(view.doc.activeElement).toBe(view.buttons[1])
        view.buttons[3].click()
        view.back.focus()
        view.media.change(false)
        expect(view.doc.activeElement).toBe(view.title)
        expect(view.back.hidden).toBe(true)
        expectSelection(view, 3)
        external.focus()
        view.media.change(true)
        expect(view.doc.activeElement).toBe(external)
        view.media.change(false)
        expect(view.doc.activeElement).toBe(external)
        expect(view.inputs[2].value).toBe("draft")
        view.buttons[0].focus()
        view.media.change(true)
        view.media.change(false)
        expect(view.doc.activeElement).toBe(view.buttons[0])
        expect(view.shell.dataset.layout).toBe("wide")
        view.dispose()
    })

    test("empty pages and disposal leave no listeners or subsequent navigation", () => {
        const empty = fixture(false, 0)
        expect(empty.media.listeners.size).toBe(0)
        expect(empty.back.listeners.size).toBe(0)
        expect(empty.shell.dataset.layout).toBeUndefined()
        empty.dispose()
        const view = fixture(true)
        view.buttons[2].click()
        expectSelection(view, 2)
        view.dispose()
        expect(view.media.listeners.size).toBe(0)
        expect(view.back.listeners.get("click")?.size).toBe(0)
        for (const button of view.buttons) {
            expect(button.listeners.get("click")?.size).toBe(0)
            expect(button.listeners.get("keydown")?.size).toBe(0)
        }
        view.buttons[0].focus()
        expect(view.buttons[0].key("ArrowDown")).toBe(false)
        view.buttons[0].click()
        view.back.click()
        view.media.change(false)
        expect(view.doc.activeElement).toBe(view.buttons[0])
        expectSelection(view, 2)
        expect(view.menu.hidden).toBe(true)
        expect(view.shell.dataset.layout).toBe("narrow")
    })
})

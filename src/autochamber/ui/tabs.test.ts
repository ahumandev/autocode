import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mountTabs } from "./tabs.js"

class FakeTab {
    attributes = new Map<string, string>()
    listeners = new Map<string, (event: KeyboardEvent) => void>()
    tabIndex = -1
    focused = false

    setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
    addEventListener(name: string, listener: (event: KeyboardEvent) => void): void { this.listeners.set(name, listener) }
    focus(): void { this.focused = true }
    click(): void { this.listeners.get("click")?.({} as KeyboardEvent) }
    key(key: string): boolean {
        let prevented = false
        this.listeners.get("keydown")?.({ key, preventDefault: (): void => { prevented = true } } as KeyboardEvent)
        return prevented
    }
}

describe("top-level tabs", () => {
    test("switches panels without replacing form state and supports roving keyboard selection", () => {
        const tabs = Array.from({ length: 4 }, (): FakeTab => new FakeTab())
        const panels = Array.from({ length: 4 }, (_, index): { hidden: boolean; value: string } => ({ hidden: index !== 0, value: "" }))
        panels[0].value = "settings draft"
        panels[2].value = "private editor input"
        mountTabs(tabs as unknown as HTMLButtonElement[], panels as unknown as HTMLElement[])
        const selected = (index: number): void => {
            expect(tabs.map((tab): string | undefined => tab.attributes.get("aria-selected")))
                .toEqual(tabs.map((_, position): string => String(position === index)))
            expect(tabs.map((tab): number => tab.tabIndex)).toEqual(tabs.map((_, position): number => position === index ? 0 : -1))
            expect(panels.map((panel): boolean => panel.hidden)).toEqual(panels.map((_, position): boolean => position !== index))
        }
        tabs[2].click()
        selected(2)
        expect(tabs[2].key("ArrowRight")).toBe(true)
        selected(3)
        expect(tabs[3].focused).toBe(true)
        expect(tabs[3].key("ArrowRight")).toBe(true)
        selected(0)
        expect(tabs[0].key("ArrowLeft")).toBe(true)
        selected(3)
        expect(tabs[3].key("Home")).toBe(true)
        selected(0)
        expect(tabs[0].key("End")).toBe(true)
        selected(3)
        expect(tabs[3].key("Enter")).toBe(false)
        expect(panels[0].value).toBe("settings draft")
        expect(panels[2].value).toBe("private editor input")
    })

    test("declares associated panels and responsive focus-visible tab styling", () => {
        const html = readFileSync(new URL("./index.html", import.meta.url), "utf8")
        const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
        for (const id of ["settings", "models", "credentials", "permissions"]) {
            expect(html).toContain(`id="tab-${id}" aria-controls="panel-${id}"`)
            expect(html).toContain(`id="panel-${id}" class="panel stack" role="tabpanel" aria-labelledby="tab-${id}"`)
        }
        expect(css).toContain(":focus-visible")
        expect(css).toContain("flex-wrap: wrap")
        expect(css).toContain('[role="tab"][aria-selected="true"]')
    })

    test("places decorative icons before unchanged tab labels", () => {
        const html = readFileSync(new URL("./index.html", import.meta.url), "utf8")
        for (const [id, icon, label] of [
            ["settings", "⚙️", "Settings"],
            ["models", "🧠", "Model profiles"],
            ["credentials", "🔑", "Credentials"],
            ["permissions", "🛡️", "Permissions"],
        ]) {
            expect(html).toMatch(new RegExp(`id="tab-${id}"[^>]*><span aria-hidden="true">${icon}</span> ${label}</button>`))
        }
    })
})

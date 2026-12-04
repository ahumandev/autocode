import { describe, expect, test } from "bun:test"
import type { HostReadyContext } from "@openchamber/sdk"
import { createDirectoryHandler, createReadyHandler } from "./ready.js"

function context(directory: string | null, mode: "light" | "dark", color: string): HostReadyContext {
    const tokens: HostReadyContext["theme"]["tokens"] = {
        background: color, elevated: color, foreground: color, muted: color, subtle: color,
        border: color, hover: color, selection: color, focus: color, primary: color,
        mutedSurface: color, elevatedForeground: color, active: color, selectionForeground: color,
        primaryForeground: color, primaryText: color, successText: color, warningText: color,
        errorText: color, infoText: color, success: color, warning: color, error: color, info: color,
        font: "sans-serif", mono: "monospace", radius: "4px",
    }
    return {
        theme: { mode, tokens }, directory, surface: "panel", locale: "en", session: null,
        connection: { connected: false, account: "" }, settings: {}, item: null,
    }
}

describe("SDK ready theme", () => {
    test("replays themes without touching draft state", () => {
        const properties = new Map<string, string>()
        const root = {
            style: { colorScheme: "", setProperty: (name: string, value: string): void => { properties.set(name, value) } },
            dataset: { ocSurface: "", ocTheme: "" },
        }
        const draft = { value: "unsaved" }
        const directories: (string | null)[] = []
        const changeDirectory = createDirectoryHandler((directory): void => {
            directories.push(directory)
            draft.value = ""
        })
        const ready = createReadyHandler(root, changeDirectory)

        ready(context("/one", "light", "#111"))
        draft.value = "unsaved"
        ready(context("/one", "dark", "#eee"))

        expect(root.style.colorScheme).toBe("dark")
        expect(root.dataset.ocTheme).toBe("dark")
        expect(properties.get("--oc-bg")).toBe("#eee")
        expect(draft.value).toBe("unsaved")
        expect(directories).toEqual(["/one"])
    })

    test("forwards directory changes after applying the theme", () => {
        const root = {
            style: { colorScheme: "", setProperty: (): void => {} },
            dataset: { ocSurface: "", ocTheme: "" },
        }
        const received: string[] = []
        const ready = createReadyHandler(root, (directory): void => { received.push(`${directory}:${root.dataset.ocTheme}`) })

        ready(context("/one", "light", "#111"))
        ready(context("/two", "dark", "#eee"))

        expect(received).toEqual(["/one:light", "/two:dark"])
    })
})

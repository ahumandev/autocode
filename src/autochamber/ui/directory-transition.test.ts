import { describe, expect, test } from "bun:test"
import { createDirectoryTransition } from "./directory-transition.js"
import { captureSettingsDraft, profileDraftFields, settingDraft } from "./drafts.js"
import type { DraftControl } from "./drafts.js"

describe("directory transitions", () => {
    test("blocks writes and waits for confirmation before clearing secrets", () => {
        const activations: (string | null)[] = []
        let suspended = false
        let secret = ""
        let warning = false
        let canCancel = false
        let clears = 0
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => secret.length > 0,
            clearSecrets: (): void => { clears++; secret = "" },
            suspend: (): void => { suspended = true },
            resume: (): void => { suspended = false },
            showWarning: (allowed): void => { warning = true; canCancel = allowed },
            hideWarning: (): void => { warning = false },
            activate: (directory): void => {
                expect(suspended).toBe(true)
                expect(secret).toBe("")
                activations.push(directory)
            },
        })
        transition.change("/one")
        secret = "example"
        transition.change("/two")
        expect(suspended).toBe(true)
        expect(warning).toBe(true)
        expect(secret).toBe("example")
        expect(activations).toEqual(["/one"])
        expect(transition.cancel()).toBe(false)
        transition.change("/one")
        expect(transition.waiting()).toBe(true)
        expect(canCancel).toBe(true)
        transition.change("/two")
        expect(canCancel).toBe(false)
        expect(transition.cancel()).toBe(false)
        transition.change("/three")
        transition.confirm()
        expect(activations).toEqual(["/one", "/three"])
        expect(secret).toBe("")
        expect(suspended).toBe(false)
        expect(warning).toBe(false)
        expect(clears).toBe(1)
    })

    test("returning to the original directory requires explicit cancel and retains inputs", () => {
        let secret = ""
        let suspended = false
        let activations = 0
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => secret.length > 0,
            clearSecrets: (): void => { secret = "" },
            suspend: (): void => { suspended = true },
            resume: (): void => { suspended = false },
            showWarning: (): void => {},
            hideWarning: (): void => {},
            activate: (): void => { activations++; secret = "" },
        })
        transition.change("/one")
        secret = "example"
        transition.change("/two")
        transition.change("/one")
        transition.change("/one")
        expect(transition.waiting()).toBe(true)
        expect(suspended).toBe(true)
        expect(transition.cancel()).toBe(true)
        transition.confirm()
        expect(secret).toBe("example")
        expect(suspended).toBe(false)
        expect(activations).toBe(1)
    })

    test("guards a changed canonical scope even when the directory string is unchanged", () => {
        let secret = ""
        let activations = 0
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => secret.length > 0,
            clearSecrets: (): void => { secret = "" },
            suspend: (): void => {},
            resume: (): void => {},
            showWarning: (): void => {},
            hideWarning: (): void => {},
            activate: (): void => { activations++; secret = "" },
        })
        transition.change("/one")
        secret = "example"
        transition.change("/one", true)
        transition.change("/one")
        transition.change("/one")
        expect(transition.waiting()).toBe(true)
        expect(transition.cancel()).toBe(false)
        expect(secret).toBe("example")
        transition.confirm()
        expect(activations).toBe(2)
        expect(secret).toBe("")
    })

    test("confirmation after returning to the original directory still clears secrets", () => {
        let secret = ""
        let activations = 0
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => secret.length > 0,
            clearSecrets: (): void => { secret = "" },
            suspend: (): void => {},
            resume: (): void => {},
            showWarning: (): void => {},
            hideWarning: (): void => {},
            activate: (): void => { expect(secret).toBe(""); activations++ },
        })
        transition.change("/one")
        secret = "example"
        transition.change("/two")
        transition.change("/one")
        expect(transition.waiting()).toBe(true)
        transition.confirm()
        expect(activations).toBe(2)
        expect(secret).toBe("")
    })

    test("stays suspended if explicit secret clearing fails", () => {
        let secret = ""
        let suspended = false
        let activations = 0
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => secret.length > 0,
            clearSecrets: (): void => { throw new Error("clear failed") },
            suspend: (): void => { suspended = true },
            resume: (): void => { suspended = false },
            showWarning: (): void => {},
            hideWarning: (): void => {},
            activate: (): void => { activations++ },
        })
        transition.change("/one")
        secret = "example"
        transition.change("/two")
        expect(() => transition.confirm()).toThrow("clear failed")
        expect(transition.waiting()).toBe(true)
        expect(suspended).toBe(true)
        expect(activations).toBe(1)
    })
})

describe("in-memory drafts", () => {
    test("keeps settings by canonical scope ID", () => {
        const drafts = new Map<string, Map<string, string>>()
        settingDraft(drafts, "scope-one").set("model", "first")
        settingDraft(drafts, "scope-two").set("model", "second")
        expect(settingDraft(drafts, "scope-one").get("model")).toBe("first")
        expect(settingDraft(drafts, "scope-two").get("model")).toBe("second")
    })

    test("captures undispatched non-secret edits for their original scope", () => {
        const drafts = new Map<string, Map<string, string>>()
        const initial = new WeakMap<DraftControl, string>()
        const text = { type: "text", dataset: { draftKey: "model" }, value: "original" }
        const select = { type: "select-one", dataset: { draftKey: "method" }, value: "auto" }
        const password = {
            type: "password", dataset: { draftKey: "secret" },
            get value(): string { throw new Error("Private value must not be read") },
        }
        initial.set(text, text.value)
        initial.set(select, select.value)
        initial.set(password, "")
        text.value = "edited without event"
        select.value = "copy"
        captureSettingsDraft(settingDraft(drafts, "scope-one"), [text, select, password], initial)
        expect([...settingDraft(drafts, "scope-one")]).toEqual([["model", "edited without event"], ["method", "copy"]])
        expect([...settingDraft(drafts, "scope-two")]).toEqual([])
    })

    test("never reads or stores private field values", () => {
        let privateReads = 0
        const fields = profileDraftFields([
            { name: "username", private: false, action: "set", value: (): string => "example-user" },
            { name: "password", private: true, action: "set", value: (): string => { privateReads++; return "example" } },
            { name: "keypass", private: true, action: "clear", value: (): string => { privateReads++; return "example" } },
        ])
        expect(privateReads).toBe(0)
        expect(fields).toEqual({
            username: { action: "set", value: "example-user" },
            keypass: { action: "clear", value: "" },
        })
    })
})

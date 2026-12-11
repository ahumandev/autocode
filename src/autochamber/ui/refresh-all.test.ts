import { describe, expect, test } from "bun:test"
import { createCombinedRefresh } from "./refresh-all.js"
import type { ProfileRefreshResult } from "./profiles-view.js"

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done): void => { resolve = done })
    return { promise, resolve }
}

describe("combined manual refresh", () => {
    test("cancels before either read and releases the private-input guard", async () => {
        const decision = deferred<boolean>()
        const calls: string[] = []
        const messages: string[] = []
        const current = { refresh: async (): Promise<ProfileRefreshResult> => { calls.push("profiles"); return "success" },
            settled: async (): Promise<ProfileRefreshResult> => "success" }
        const run = createCombinedRefresh(() => current, () => true, (message): void => { messages.push(message) }, {
            begin: (): Promise<boolean> => { calls.push("confirm"); return decision.promise },
            end: (): void => { calls.push("release") },
        })
        const operation = run(async (): Promise<void> => { calls.push("settings") })
        await run(async (): Promise<void> => { calls.push("duplicate") })
        expect(calls).toEqual(["confirm"])
        decision.resolve(false)
        await operation
        expect(calls).toEqual(["confirm", "release"])
        expect(messages).toEqual(["Refresh canceled; private profile inputs remain."])
    })

    test("releases the guard after confirmed refresh and independent failures", async () => {
        const calls: string[] = []
        const messages: string[] = []
        const current = { refresh: async (): Promise<ProfileRefreshResult> => { calls.push("profiles"); return "failed" },
            settled: async (): Promise<ProfileRefreshResult> => "success" }
        const run = createCombinedRefresh(() => current, () => true, (message): void => { messages.push(message) }, {
            begin: async (): Promise<boolean> => { calls.push("confirm-and-clear"); return true },
            end: (): void => { calls.push("release") },
        })
        await run(async (): Promise<void> => { calls.push("settings"); throw new Error("Synthetic failure") })
        expect(calls).toEqual(["confirm-and-clear", "settings", "profiles", "release"])
        expect(messages).toEqual(["Refreshing profiles.", "Profiles could not be refreshed. Check Credentials for details."])
    })

    test("runs settings before profiles, reports failures independently, and blocks duplicate requests", async () => {
        const settings = deferred<void>()
        const profiles = deferred<ProfileRefreshResult>()
        const calls: string[] = []
        const messages: string[] = []
        const current = { refresh: (): Promise<ProfileRefreshResult> => { calls.push("profiles"); return profiles.promise },
            settled: async (): Promise<ProfileRefreshResult> => "success" }
        const run = createCombinedRefresh(() => current, () => true, (message): void => { messages.push(message) })
        const first = run(async (): Promise<void> => { calls.push("settings"); await settings.promise; throw new Error("Synthetic failure") })
        await run(async (): Promise<void> => { calls.push("duplicate") })
        expect(calls).toEqual(["settings"])
        settings.resolve()
        await Promise.resolve()
        await Promise.resolve()
        expect(calls).toEqual(["settings", "profiles"])
        profiles.resolve("failed")
        await first
        expect(messages).toEqual(["Refreshing profiles.", "Profiles could not be refreshed. Check Credentials for details."])
    })

    test("joins a remounted profile's initial read instead of reloading old or new mount", async () => {
        const calls: string[] = []
        const first = { refresh: async (): Promise<ProfileRefreshResult> => { calls.push("old"); return "success" },
            settled: async (): Promise<ProfileRefreshResult> => "success" }
        const replacement = { refresh: async (): Promise<ProfileRefreshResult> => { calls.push("duplicate"); return "success" },
            settled: async (): Promise<ProfileRefreshResult> => { calls.push("join"); return "success" } }
        let current = first
        const messages: string[] = []
        const run = createCombinedRefresh(() => current, () => true, (message): void => { messages.push(message) })
        await run(async (): Promise<void> => { calls.push("settings"); current = replacement })
        expect(calls).toEqual(["settings", "join"])
        expect(messages).toEqual(["Refreshing profiles.", ""])
    })

    test("does not access or report profiles after the directory becomes inactive", async () => {
        let active = true
        const calls: string[] = []
        const messages: string[] = []
        const current = { refresh: async (): Promise<ProfileRefreshResult> => { calls.push("refresh"); return "success" },
            settled: async (): Promise<ProfileRefreshResult> => { calls.push("join"); return "success" } }
        const run = createCombinedRefresh(() => current, () => active, (message): void => { messages.push(message) })
        await run(async (): Promise<void> => { active = false })
        expect(calls).toEqual([])
        expect(messages).toEqual([])
    })

    test("ignores stale profile completion after a directory change", async () => {
        let active = true
        const read = deferred<ProfileRefreshResult>()
        const messages: string[] = []
        const current = { refresh: (): Promise<ProfileRefreshResult> => read.promise,
            settled: async (): Promise<ProfileRefreshResult> => "success" }
        const run = createCombinedRefresh(() => current, () => active, (message): void => { messages.push(message) })
        const operation = run(async (): Promise<void> => {})
        await Promise.resolve()
        await Promise.resolve()
        active = false
        read.resolve("failed")
        await operation
        expect(messages).toEqual(["Refreshing profiles."])
    })
})

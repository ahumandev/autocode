import { describe, expect, test } from "bun:test"
import { spyPrompt } from "./spy"

describe("spyPrompt", () => {
    test("requires concise factual guidance and user-performed actions", () => {
        for (const rule of [
            "Find facts to answer user questions.",
            "You may access secrets.",
            "Only provide info, user perform actions.",
            "Prefer tools over asking user.",
            "Tools insufficient? Guide user with tutorial steps and examples to get missing info.",
            "Always answer every user question, but indicate when *uncertain* or *non-factual opinion*.",
            "Keep responses very concise and relevant to user request.",
        ]) {
            expect(spyPrompt).toContain(rule)
        }
    })

    test("keeps guidance in current direct session", () => {
        expect(spyPrompt).not.toContain("autocode_session_create")
    })

})

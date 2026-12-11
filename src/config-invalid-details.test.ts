import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSettings, settingsRevision } from "./autochamber/settings"
import { loadAutocodeConfigDetails } from "./config"

test.serial("invalid config details retain safe revisions and redact ambiguous credentials", async (): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), "autocode-invalid-details-"))
    const previous = process.env.OPENCODE_CONFIG_DIR
    try {
        process.env.OPENCODE_CONFIG_DIR = root
        const global = join(root, "autocode.jsonc")
        const project = join(root, "project")
        const local = join(project, ".opencode", "autocode.jsonc")
        await mkdir(join(project, ".opencode"), { recursive: true })
        const raw = '{ "autocode": { // missing value\n "tier": } }'
        await writeFile(global, raw)
        const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
        const candidate = details.candidates.find((item): boolean => item.roles.includes("global"))
        expect(candidate).toMatchObject({ state: "invalid", raw, bytes: Buffer.from(raw) })
        const snapshot = await readSettings({ worktree: project, directory: project })
        const scope = snapshot.scopes.find((item): boolean => item.roles.includes("global"))
        expect(scope?.state).toBe("invalid")
        expect(scope?.revision).toBe(settingsRevision(global, Buffer.from(raw)))
        expect(snapshot.issue?.code).toBe("invalid_config")

        await writeFile(global, "{}")
        await writeFile(local, raw)
        const localDetails = await loadAutocodeConfigDetails({ worktree: project, directory: project })
        expect(localDetails.candidates.find((item): boolean => item.roles.includes("active")))
            .toMatchObject({ state: "invalid", raw, bytes: Buffer.from(raw) })

        const canary = "private-value-canary"
        const ambiguous = [
            `{"autocode":{"credentials":{"text":{"db":{"PROFILE":{"connection":"${canary}"`,
            `{"autocode":{"\\u0063redentials":{"text":{"db":{"PROFILE":{"connection":"${canary}"`,
            `{"autocode":{"memory":{"directory":"${canary}\\`,
        ]
        for (const malformed of ambiguous) {
            await writeFile(local, malformed)
            const result = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(result.failure?.kind).toBe("invalid")
            expect(result.candidates.find((item): boolean => item.roles.includes("active"))?.state).toBe("unreadable")
            expect(JSON.stringify(result)).not.toContain(canary)
        }
        await writeFile(global, ambiguous[0])
        const redacted = await loadAutocodeConfigDetails({ worktree: project, directory: project })
        expect(redacted.candidates.find((item): boolean => item.roles.includes("global"))).toMatchObject({
            state: "unreadable", validity: "invalid", revision: settingsRevision(global, Buffer.from(ambiguous[0])),
        })
        expect(JSON.stringify(redacted)).not.toContain(canary)
        const redactedSnapshot = await readSettings({ worktree: project, directory: project })
        expect(redactedSnapshot.scopes.find((item): boolean => item.roles.includes("global"))).toMatchObject({
            state: "invalid", revision: settingsRevision(global, Buffer.from(ambiguous[0])),
        })
        expect(JSON.stringify(redactedSnapshot)).not.toContain(canary)
        await writeFile(global, "{}")
        await writeFile(local, Buffer.concat([Buffer.from(raw), Buffer.from([0xff])]))
        const binary = await loadAutocodeConfigDetails({ worktree: project, directory: project })
        expect(binary.candidates.find((item): boolean => item.roles.includes("active"))?.state).toBe("unreadable")
    } finally {
        if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = previous
        await rm(root, { recursive: true, force: true })
    }
})

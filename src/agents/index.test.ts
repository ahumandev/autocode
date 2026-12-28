import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyExternalDirectoryPolicy, applySandboxPlatformPolicy, applyWindowsSandboxPolicy, buildAgents as buildV2Agents, getAgentPermission as getV2AgentPermission, getAgentTier, toV2Permissions, type AutocodeAgentConfig } from "./index"
import { executeOpencodePrompt } from "./prompts/execute_opencode"
import { buildExecuteOsPrompt } from "./prompts/execute_os"
import { queryAutocodePrompt } from "./prompts/query_autocode"
import { queryConfigPrompt } from "./prompts/query_config"
import { queryOsPrompt } from "./prompts/query_os"
import { queryYoutubePrompt } from "./prompts/query_youtube"
import { advisePrompt } from "./prompts/advise"
import { assistPrompt } from "./prompts/assist"
import { autoPrompt } from "./prompts/auto"
import { designPrompt } from "./prompts/design"
import { spyPrompt } from "./prompts/spy"
import { buildTroubleshootPrompt } from "./prompts/auto_troubleshoot"
import { createPlatformCapabilities } from "../utils/platform"
import { permissionEffect, type PermissionRule } from "../utils/permissions"
import { matchExternalDirectoryAction } from "../utils/external_directory"
import { resolveMemoryIndexPath } from "../utils/memory_directory"
import { createAutocodeMdCreateTool } from "../tools/autocode_md_create"
import { createAutocodeMdReadTool } from "../tools/autocode_md_read"
import { createToolContext } from "../tools/test_context"

function permissionRule(permission: unknown, key: string): unknown {
    if (!permission) return undefined
    if (!Array.isArray(permission)) return (permission as Record<string, unknown>)[key]
    const action = key === "task" ? "subagent" : key === "bash" ? "shell" : key === "write" ? "edit" : key
    const rules = permission.filter((rule) => rule.action === action)
    if (!rules.length) return undefined
    if (rules.every((rule) => rule.resource === "*")) return rules.at(-1)?.effect
    return Object.fromEntries(rules.map((rule) => [rule.resource, rule.effect]))
}

function permissionObject(permission: AutocodeAgentConfig["permissions"] | Record<string, unknown> | undefined): Record<string, unknown> {
    if (!permission) return {}
    if (!Array.isArray(permission)) return permission as Record<string, unknown>
    return Object.fromEntries([...new Set(permission.map((rule) => rule.action))].map((action) => [action, permissionRule(permission, action)]))
}

function buildAgents(...args: Parameters<typeof buildV2Agents>): ReturnType<typeof buildV2Agents> & Record<string, { permission?: Record<string, unknown> }> {
    return Object.fromEntries(Object.entries(buildV2Agents(...args)).map(([name, agent]) => [name, {
        ...agent,
        permission: Object.fromEntries([...new Set(agent.permissions?.map((rule) => rule.action) ?? [])]
            .map((action) => [action === "subagent" ? "task" : action === "shell" ? "bash" : action, permissionRule(agent.permissions, action)])),
    }])) as ReturnType<typeof buildV2Agents> & Record<string, { permission?: Record<string, unknown> }>
}

function getAgentPermission(...args: Parameters<typeof getV2AgentPermission>): Record<string, unknown> {
    return permissionObject(getV2AgentPermission(...args))
}

function resolvePermissionRule(rules: Record<string, unknown>, name: string): unknown {
    if (name in rules) return rules[name]
    const wildcard = Object.entries(rules).find(([pattern]) => pattern !== "*" && pattern.endsWith("*") && name.startsWith(pattern.slice(0, -1)))
    return wildcard?.[1] ?? rules["*"]
}

const sandboxToolNames = ["autocode_sandbox_create", "autocode_sandbox_cli", "autocode_sandbox_delete", "autocode_sandbox_edit", "autocode_sandbox_glob", "autocode_sandbox_grep", "autocode_sandbox_read", "autocode_sandbox_copy"]
const executeScriptSandboxToolNames = ["autocode_sandbox_cli", "autocode_sandbox_config_edit", "autocode_sandbox_config_read", "autocode_sandbox_config_remove", "autocode_sandbox_copy", "autocode_sandbox_create", "autocode_sandbox_delete", "autocode_sandbox_edit", "autocode_sandbox_glob", "autocode_sandbox_grep", "autocode_sandbox_read"]
const primaryAgents = ["assist", "advise", "auto", "design", "spy"] as const
const executeRestToolNames = ["autocode_rest"]
const executeOpencodeAllowedPermissionKeys = ["autocode_config_*", "autocode_md_*"]
const executeOpencodeForbiddenToolKeys = ["apply_patch", "bash", "execute", "patch", "task", "write"]
const executeOpencodeAllowedSkillNames = ["author-agent", "author-command", "customize-opencode", "author-skill", "author-rules"]
const queryAutocodeAllowedPermissionKeys = ["autocode_config_read", "autocode_md_read", "autocode_md_frontmatter_read", "open_websearch*", "webfetch", "websearch*"]
const queryAutocodeForbiddenWritePermissionKeys = ["apply_patch", "bash", "edit", "execute", "patch", "task", "write"]
const queryAutocodeAllowedSkillNames = ["author-agent", "author-command", "customize-opencode", "author-skill"]
const managedAgentTiers = {
    compaction: "context",
    title: "cheap",
    assist: "balanced",
    advise: "balanced",
    spy: "spy",
    auto: "smart",
    design: "balanced",
    "assist-browser": "operator",
    "assist-git-conflict": "balanced",
    "auto-author": "smart",
    "auto-design": "smart",
    "auto-feature": "smart",
    "auto-general": "balanced",
    "auto-refactor": "smart",
    "auto-research": "smart",
    "auto-review-api": "smart",
    "auto-review-ui": "smart",
    "auto-test": "balanced",
    "auto-troubleshoot": "smart",
    "execute-author": "balanced",
    "execute-code": "balanced",
    "execute-debug": "balanced",
    "execute-document": "balanced",
    "execute-os": "balanced",
    "execute-script": "balanced",
    "execute-ssh": "balanced",
    "execute-config": "operator",
    "execute-excel": "operator",
    "execute-opencode": "operator",
    "execute-rest": "operator",
    "execute-sandbox": "operator",
    "learn-memory": "context",
    "query-autocode": "fast",
    "query-browser": "fast",
    "query-config": "fast",
    "query-git": "fast",
    "query-memory": "fast",
    "query-os": "fast",
    "query-ssh": "fast",
    "query-code": "context",
    "query-db": "context",
    "query-excel": "context",
    "query-text": "context",
    "query-web": "context",
    "query-youtube": "context",
} as const

const legacyAgentIds = [
    "assist_browser", "assist_git_conflict", "auto_author", "auto_design", "auto_feature", "auto_general", "auto_refactor", "auto_research", "auto_review_api", "auto_review_ui", "auto_test", "auto_troubleshoot",
    "document_agents", "document_conventions", "document_code", "document_env", "document_install", "document_prd", "document_ux",
    "execute_author", "execute_code", "execute_config", "execute_debug", "execute_document", "execute_excel", "execute_opencode", "execute_os", "execute_rest", "execute_sandbox", "execute_script", "execute_ssh",
    "query_autocode", "query_browser", "query_code", "query_config", "query_db", "query_excel", "query_git", "query_os", "query_skills", "query_ssh", "query_text", "query_web", "query_youtube",
] as const

const unaffectedAgentIds = ["build", "compaction", "explore", "general", "plan", "title", "advise", "assist", "auto", "design", "spy"] as const
const removedAgentIds = ["document-agents", "document-conventions", "document-code", "document-env", "document-install", "document-prd", "document-ux", "query-docs", "memory"] as const

const configuredManagedAgentTiers = { balanced: {}, smart: {}, spy: {} }

describe("agent policies", () => {
    test("buildAgents registers the exact managed agent IDs", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)

        expect(Object.keys(agents).sort()).toEqual([
            "advise", "assist", "assist-browser", "assist-git-conflict", "auto", "auto-author", "auto-design",
            "auto-feature", "auto-general", "auto-refactor", "auto-research", "auto-review-api", "auto-review-ui",
            "auto-test", "auto-troubleshoot", "build", "compaction", "design", "execute-author", "execute-code",
            "execute-config", "execute-debug", "execute-document", "execute-excel", "execute-opencode", "execute-os",
            "execute-rest", "execute-sandbox", "execute-script", "execute-ssh", "explore", "general", "learn-memory",
            "plan", "query-autocode", "query-browser", "query-code", "query-config", "query-db", "query-excel",
            "query-git", "query-memory", "query-os", "query-ssh", "query-text", "query-web", "query-youtube",
            "spy", "spy-browser", "spy-db", "spy-files", "spy-git", "spy-memory", "spy-ssh", "title",
        ].sort())
    })

    test("emits ordered V2 rules with shell and subagent actions", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))
        const assist = agents.assist?.permissions

        expect(agents.assist).not.toHaveProperty("permission")
        expect(assist?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
        expect(permissionEffect(assist, "subagent", "auto-research")).toBe("allow")
        expect(permissionEffect(assist, "subagent", "auto-feature")).toBe("deny")
        expect(permissionEffect(assist, "external_directory", "/unconfigured/file.md")).toBe("ask")
        expect(permissionEffect(agents["execute-os"]?.permissions, "shell", "*")).toBe("allow")
        expect(permissionEffect(agents["execute-os"]?.permissions, "autocode_autochamber_install", "*")).toBe("allow")
        expect(assist?.some((rule) => rule.action === "task" || rule.action === "bash")).toBe(false)
    })

    test("auto registers V2 new and resumed subagent guidance without changing delegation access", () => {
        const auto = buildV2Agents(createPlatformCapabilities("linux"), {}, undefined, configuredManagedAgentTiers).auto

        expect(auto?.prompt).toContain(autoPrompt)
        expect(auto?.prompt).toContain("New task: call `subagent` with `agent`, `description`, and `prompt`; omit `sessionID`.")
        expect(auto?.prompt).toContain("Save the `sessionID` returned by `subagent` for followups.")
        expect(auto?.prompt).toContain("call `subagent` again with that returned `sessionID`.")
        expect(auto?.prompt).not.toContain("task_id")
        expect(permissionEffect(auto?.permissions, "subagent", "auto-feature")).toBe("allow")
        expect(permissionEffect(auto?.permissions, "subagent", "learn-memory")).toBe("allow")
        expect(permissionEffect(auto?.permissions, "subagent", "query-memory")).toBe("allow")
        expect(permissionEffect(auto?.permissions, "subagent", "memory")).toBe("deny")
        expect(permissionEffect(auto?.permissions, "subagent", "query-code")).toBe("deny")
        expect(permissionEffect(auto?.permissions, "subagent", "execute-code")).toBe("deny")
        expect(auto?.permissions?.some((rule) => rule.action === "task")).toBe(false)
    })

    test("query-config grants only read access under ordered V2 rules", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))
        const permissions = agents["query-config"]?.permissions

        expect(agents["query-config"]?.prompt).toContain(queryConfigPrompt)
        expect(permissionEffect(permissions, "autocode_config_read", "*")).toBe("allow")
        for (const action of ["autocode_config_edit", "autocode_config_remove", "autocode_config_unknown", "edit"]) {
            expect(permissionEffect(permissions, action, "*")).toBe("deny")
        }
    })

    test("delegation follows ordered V2 role restrictions without stale agent grants", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))

        expect(permissionEffect(agents.assist?.permissions, "subagent", "execute-document")).toBe("allow")
        expect(permissionEffect(agents.assist?.permissions, "subagent", "document-agents")).toBe("deny")
        expect(permissionEffect(agents.advise?.permissions, "subagent", "execute-document")).toBe("deny")
        expect(permissionEffect(agents["auto-general"]?.permissions, "subagent", "auto-troubleshoot")).toBe("deny")
        expect(permissionEffect(agents["auto-general"]?.permissions, "subagent", "query-code")).toBe("allow")
        expect(permissionEffect(agents["execute-document"]?.permissions, "subagent", "document-code")).toBe("deny")
        expect(permissionEffect(agents["execute-document"]?.permissions, "subagent", "query-code")).toBe("allow")
        for (const agent of Object.values(agents)) {
            expect(agent.permissions?.some((rule) => rule.action === "subagent" && rule.resource === "query_architect")).toBe(false)
        }
    })

    test("delegation prompts reference permitted document research workers", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))
        const document = agents["execute-document"]

        expect(agents.advise?.prompt).not.toContain("call execute-document")
        expect(agents["auto-general"]?.prompt).not.toContain("delegate to `auto-troubleshoot`")
        for (const child of ["query-code", "query-text"]) {
            expect(document?.prompt).toContain(`\`${child}\` subagent`)
            expect(permissionEffect(document?.permissions, "subagent", child)).toBe("allow")
        }
        expect(permissionEffect(document?.permissions, "subagent", "auto-author")).toBe("deny")
    })

    test("auto delegation prompt uses V2 subagent arguments and returned session IDs", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), {}, undefined, configuredManagedAgentTiers)
        const prompt = String(agents.auto?.prompt ?? "")

        expect(prompt).toContain("New task: call `subagent` with `agent`, `description`, and `prompt`; omit `sessionID`.")
        expect(prompt).toContain("Save the `sessionID` returned by `subagent` for followups.")
        expect(prompt).toContain("call `subagent` again with that returned `sessionID`")
        expect(prompt).not.toContain("task_id")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "auto-feature")).toBe("allow")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "learn-memory")).toBe("allow")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "query-memory")).toBe("allow")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "memory")).toBe("deny")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "query-code")).toBe("deny")
        expect(permissionEffect(agents.auto?.permissions, "subagent", "execute-code")).toBe("deny")
    })

    test("session handoff prompts reuse the session tool's exact link", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), {}, undefined, configuredManagedAgentTiers)
        for (const agent of [agents.auto, agents.design]) {
            expect(agent?.prompt).toContain("include the exact Markdown link from the tool response's `message`")
            expect(agent?.prompt).toContain("never reconstruct the URL from the session ID or append a path")
        }
    })

    test("registered delegation prompts and browser description use returned V2 session IDs", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))

        for (const agent of Object.values(agents)) {
            expect(agent.prompt ?? "").not.toContain("task_id")
            expect(agent.description ?? "").not.toContain("task_id")
        }
        expect(agents["auto-research"]?.prompt).toContain("start new subagent without `sessionID`")
        expect(agents["auto-troubleshoot"]?.prompt).toContain("call `subagent` again with returned `sessionID`")
        expect(agents.advise?.prompt).toContain("follow up with returned `sessionID`")
        expect(agents["assist-browser"]?.prompt).toContain("omits `sessionID` on the first `subagent` call and reuses the returned `sessionID` on followups")
        expect(agents["assist-browser"]?.description).toContain("resumed with returned `sessionID`")
    })

    test("applies external-directory rules based on question permission", () => {
        const agents = applyExternalDirectoryPolicy({
            ask_capable: {
                permission: {
                    external_directory: "ask",
                    question: "allow",
                },
            },
            ask_not_capable: {
                permission: {
                    external_directory: "allow",
                },
            },
        }, {
            "/allowed/*": "allow",
            "/review/*": "ask",
            "/blocked/*": "deny",
        })

        expect(permissionRule(agents.ask_capable?.permission, "external_directory")).toEqual({
            "*": "ask",
            "/allowed/*": "allow",
            "/review/*": "ask",
            "/blocked/*": "deny",
        })
        expect(permissionRule(agents.ask_not_capable?.permission, "external_directory")).toEqual({
            "*": "allow",
            "/allowed/*": "allow",
            "/review/*": "deny",
            "/blocked/*": "deny",
        })
    })

    test("preserves ordered V2 rules and appends agent denial after global allowance", () => {
        const globalRules = [
            { action: "external_directory", resource: "/shared/*", effect: "allow" as const },
            { action: "external_directory", resource: "*", effect: "deny" as const },
        ]
        const agents = applyExternalDirectoryPolicy({
            restricted: { permission: { external_directory: { "/shared/*": "deny" }, question: "allow" } },
            defaulted: { permission: { question: "allow" } },
            final_deny: { permission: { external_directory: { "/shared/*": "allow", "*": "deny" }, question: "allow" } },
        }, globalRules)
        const rules = toV2Permissions(agents.restricted?.permission)

        expect(permissionEffect(rules, "external_directory", "/shared/file.md")).toBe("deny")
        expect(permissionEffect(toV2Permissions(agents.defaulted?.permission), "external_directory", "/shared/file.md")).toBe("deny")
        expect(permissionEffect(toV2Permissions(agents.final_deny?.permission), "external_directory", "/shared/file.md")).toBe("deny")
        expect(rules.filter((rule) => rule.action === "external_directory").map((rule) => rule.resource)).toEqual([
            "*", "/shared/*", "*", "/shared/*",
        ])
    })

    test("default agent ask does not override configured global allowance", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), [
            { action: "external_directory", resource: "*", effect: "ask" },
            { action: "external_directory", resource: "/allowed/*", effect: "allow" },
        ])

        expect(permissionEffect(agents.assist?.permissions, "external_directory", "/allowed/file.md")).toBe("allow")
    })

    test("denies sandbox tools on unsupported sandbox platforms", () => {
        const agents = applySandboxPlatformPolicy({
            "execute-sandbox": {
                permission: {
                    autocode_sandbox_cli: "allow",
                },
            },
            wildcard_sandbox: {
                permission: {
                    "autocode_sandbox_*": "allow",
                },
            },
            string_permission: {
                permission: "allow",
            },
            unrelated: {
                permission: {
                    read: "allow",
                },
            },
        }, "darwin")

        expect(agents["execute-sandbox"]?.disable).toBe(true)
        for (const toolName of sandboxToolNames) {
            expect(permissionRule(agents["execute-sandbox"]?.permission, toolName)).toBe("deny")
        }
        expect(permissionRule(agents.wildcard_sandbox?.permission, "autocode_sandbox_cli")).toBe("deny")
        expect(permissionRule(agents.string_permission?.permission, "autocode_sandbox_create")).toBe("deny")
        expect(permissionRule(agents.unrelated?.permission, "autocode_sandbox_cli")).toBeUndefined()
    })

    test("keeps sandbox permissions unchanged on supported sandbox platforms", () => {
        const agents = applySandboxPlatformPolicy({
            "execute-sandbox": {
                permission: {
                    autocode_sandbox_cli: "allow",
                },
            },
            wildcard_sandbox: {
                permission: {
                    "autocode_sandbox_*": "allow",
                },
            },
        }, { platform: "linux", env: {}, bwrapUsable: true })

        expect(agents["execute-sandbox"]?.disable).toBeUndefined()
        expect(permissionRule(agents["execute-sandbox"]?.permission, "autocode_sandbox_cli")).toBe("allow")
        expect(permissionRule(agents.wildcard_sandbox?.permission, "autocode_sandbox_*")).toBe("allow")
    })

    test("execute-sandbox allows native sandbox file tools", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })

        for (const toolName of ["autocode_sandbox_edit", "autocode_sandbox_glob", "autocode_sandbox_grep", "autocode_sandbox_read"]) {
            expect(permissionRule(agents["execute-sandbox"]?.permission, toolName)).toBe("allow")
        }
        expect(permissionRule(agents["execute-sandbox"]?.permission, "autocode_sandbox_copy")).toEqual({ sandbox_target: "allow", local_target: "allow" })
    })

    test("buildAgents returns policy-applied definitions with current internal tier metadata", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {
            "/configured/*": "allow",
        }, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)

        expect(agents.assist?.mode).toBe("primary")
        expect(agents.auto?.mode).toBe("primary")
        expect(agents["execute-sandbox"]?.mode).toBe("subagent")
        expect(permissionRule(agents.design?.permission, "external_directory")).toEqual(expect.objectContaining({
            "*": "ask",
            "/configured/*": "allow",
        }))
        expect(permissionRule(agents.assist?.permission, "external_directory")).toEqual(expect.objectContaining({
            "*": "ask",
            "/configured/*": "allow",
        }))
        expect(agents.auto?.tier).toBe("smart")
        expect(agents.assist?.tier).toBe("balanced")
        expect(permissionRule(agents["execute-document"]?.permission, "autocode_dependencies")).toBeUndefined()
    })

    test("agents retain restricted child boundaries", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), {}, undefined, configuredManagedAgentTiers)

        for (const name of ["advise", "auto", "design", "auto-author", "auto-design", "auto-feature", "auto-refactor", "auto-research", "auto-review-api", "auto-review-ui", "auto-test", "auto-troubleshoot", "execute-debug", "execute-document", "execute-excel"]) {
            expect(permissionEffect(agents[name]?.permissions, "subagent", "unrelated-child")).toBe("deny")
        }
        expect(permissionEffect(agents.assist?.permissions, "subagent", "auto-feature")).toBe("deny")
        expect(permissionEffect(agents["auto-general"]?.permissions, "subagent", "auto-test")).toBe("deny")
        for (const child of ["query-code", "query-web"]) {
            expect(permissionEffect(agents["auto-research"]?.permissions, "subagent", child)).toBe("allow")
        }
        expect(permissionEffect(agents["execute-debug"]?.permissions, "subagent", "query-code")).toBe("deny")
    })

    test("OpenChamber memory stays denied across agent types without changing other tools", () => {
        for (const platform of ["linux", "win32"] as const) {
            const agents = buildV2Agents(createPlatformCapabilities(platform), {}, undefined, configuredManagedAgentTiers)
            for (const agent of Object.values(agents)) {
                expect(agent.permissions?.at(-1)).toEqual({ action: "openchamber_memory", resource: "*", effect: "deny" })
                expect(permissionEffect(agent.permissions, "openchamber_memory", "*")).toBe("deny")
                expect(permissionEffect(agent.permissions, "openchamber_memory", "synthetic-note")).toBe("deny")
                if (agent.prompt) {
                    expect(agent.prompt).toContain("OpenChamber knowledge notes and saved plans are optional context")
                }
            }
            expect(permissionEffect(agents.design?.permissions, "openchamber_knowledge", "*")).toBe("allow")
            expect(permissionEffect(agents["auto-design"]?.permissions, "openchamber_knowledge", "*")).toBe("allow")
            expect(permissionEffect(agents.assist?.permissions, "openchamber_render", "*")).toBe("allow")
            expect(permissionEffect(agents.auto?.permissions, "openchamber_notify", "*")).toBe("allow")
            expect(permissionEffect(agents["auto-general"]?.permissions, "openchamber_knowledge", "*")).toBe("allow")
            expect(permissionEffect(agents["auto-general"]?.permissions, "openchamber_plans", "*")).toBe("allow")
            expect(permissionEffect(agents["query-code"]?.permissions, "openchamber_knowledge", "*")).toBe("deny")
        }
    })

    test("split memory agents register with their tiers across tier configurations", () => {
        const capabilities = createPlatformCapabilities("linux")
        expect(getAgentTier("query-memory")).toBe("fast")
        expect(getAgentTier("learn-memory")).toBe("context")
        expect(getAgentTier("memory")).toBeUndefined()

        for (const tiers of [{}, { balanced: {} }, { smart: {} }, { spy: {} }, configuredManagedAgentTiers]) {
            const agents = buildV2Agents(capabilities, {}, undefined, tiers)
            expect(agents.memory).toBeUndefined()
            for (const [name, tier] of [["query-memory", "fast"], ["learn-memory", "context"]] as const) {
                expect(agents[name]).toBeDefined()
                expect(agents[name]?.disable).not.toBe(true)
                expect(agents[name]?.tier).toBe(tier)
            }
        }
    })

    test("split memory agents enforce Markdown read and write roles", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))
        const query = agents["query-memory"]?.permissions
        const learn = agents["learn-memory"]?.permissions

        expect(query?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
        expect(permissionEffect(query, "unconfigured_tool", "*")).toBe("deny")
        expect(learn).toContainEqual({ action: "autocode_md_*", resource: "*", effect: "allow" })
        for (const permissions of [query, learn]) {
            for (const action of ["autocode_md_read", "autocode_md_frontmatter_read"]) {
                expect(permissionEffect(permissions, action, "*")).toBe("allow")
            }
            for (const action of ["autocode_config_read", "autocode_config_edit", "subagent"]) {
                expect(permissionEffect(permissions, action, "*")).toBe("deny")
            }
        }
        for (const action of ["autocode_md_create", "autocode_md_h1", "autocode_md_update", "autocode_md_remove", "autocode_md_frontmatter_edit"]) {
            expect(permissionEffect(query, action, "*")).toBe("deny")
            expect(permissionEffect(learn, action, "*")).toBe("allow")
        }
    })

    test("split memory prompts use the resolved default and configured index paths", () => {
        const linux = createPlatformCapabilities("linux")
        const projectDirectory = join(tmpdir(), "memory-registration", "project")
        const cases = [undefined, join("notes", "memory"), join(tmpdir(), "shared-memory")]

        for (const memoryDirectory of cases) {
            const indexPath = resolveMemoryIndexPath(projectDirectory, memoryDirectory)
            const agents = buildV2Agents(linux, {}, undefined, {}, { projectDirectory, memoryDirectory })
            for (const name of ["query-memory", "learn-memory"] as const) {
                expect(agents[name]?.prompt).toContain(indexPath)
            }
        }
    })

    test("execute-document grants Markdown tools and host reads without native edits on Linux", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"), {}, undefined, {}, { projectDirectory: "/project" })
        const permissions = agents["execute-document"]?.permissions
        expect(permissions?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })

        for (const action of ["autocode_md_read", "autocode_md_create", "autocode_md_h1", "autocode_md_update", "autocode_md_remove", "autocode_md_frontmatter_read", "autocode_md_frontmatter_edit"]) {
            expect(permissionEffect(permissions, action, "*")).toBe("allow")
        }
        for (const path of ["/project/AGENTS.md", "/project/docs/guide.md", "src/README.md", "/project/notes.md"]) {
            expect(permissionEffect(permissions, "read", path)).toBe("allow")
            expect(permissionEffect(permissions, "edit", path)).toBe("deny")
        }
        for (const action of ["shell", "execute", "autocode_config_edit", "autocode_sandbox_cli"]) expect(permissionEffect(permissions, action, "*")).toBe("deny")
        expect(permissionEffect(permissions, "external_directory", "/other/README.md")).toBe("ask")
    })

    test("execute-document grants Markdown tools and host reads without native edits on Windows", () => {
        const agents = buildV2Agents(createPlatformCapabilities("win32"), {}, undefined, {}, { projectDirectory: "C:\\Project" })
        const permissions = agents["execute-document"]?.permissions

        for (const action of ["autocode_md_read", "autocode_md_create", "autocode_md_update", "autocode_md_remove", "autocode_md_frontmatter_edit"]) {
            expect(permissionEffect(permissions, action, "*")).toBe("allow")
        }
        for (const path of ["C:\\Project\\AGENTS.md", "C:\\Project\\docs\\guide.md", "src\\README.md"]) {
            expect(permissionEffect(permissions, "read", path)).toBe("allow")
            expect(permissionEffect(permissions, "edit", path)).toBe("deny")
        }
        for (const action of ["shell", "execute", "autocode_config_edit", "autocode_sandbox_cli"]) expect(permissionEffect(permissions, action, "*")).toBe("deny")
        expect(permissionEffect(permissions, "external_directory", "C:\\Other\\README.md")).toBe("ask")
    })

    test("write aliases convert to scoped edit rules on Linux and Windows", () => {
        const cases = [
            { allowed: ["/project/AGENTS.md", "/project/README.md", "AGENTS.md", "README.md"], denied: ["/project/src/AGENTS.md", "src/README.md", "/project/other.md"] },
            { allowed: ["C:\\Project\\AGENTS.md", "C:\\Project\\README.md", "AGENTS.md", "README.md"], denied: ["C:\\Project\\src\\AGENTS.md", "src\\README.md", "C:\\Project\\other.md"] },
        ] as const

        for (const { allowed, denied } of cases) {
            const write = Object.fromEntries(allowed.map((path) => [path, "allow" as const]))
            const converted = toV2Permissions({ "*": "deny", write })
            expect(converted.filter((rule) => rule.action === "edit")).toEqual(allowed.map((resource) => ({ action: "edit", resource, effect: "allow" })))
            for (const path of allowed) expect(permissionEffect(converted, "edit", path)).toBe("allow")
            for (const path of denied) expect(permissionEffect(converted, "edit", path)).toBe("deny")
        }
    })

    test("execute-document Markdown tools operate on nested workspace files and guard external paths", async () => {
        const root = mkdtempSync(join(tmpdir(), "document-policy-"))
        const projectDirectory = join(root, "project")
        const docs = join(projectDirectory, "docs")
        const external = join(root, "external.md")
        const previousConfig = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = join(root, "config")
        mkdirSync(docs, { recursive: true })
        writeFileSync(external, "# External\n")

        try {
            const permissions = buildV2Agents(createPlatformCapabilities(process.platform), {}, undefined, {}, { projectDirectory })["execute-document"]?.permissions
            const context = Object.assign(createToolContext({
                agent: "execute-document",
                directory: projectDirectory,
                worktree: projectDirectory,
                ask: async () => { throw new Error("External access denied") },
            }), { externalDirectoryPermissions: permissions })
            const create = createAutocodeMdCreateTool()
            const read = createAutocodeMdReadTool()
            const nested = join(docs, "guide.md")

            expect(permissionEffect(permissions, "autocode_md_create", "*")).toBe("allow")
            expect(permissionEffect(permissions, "autocode_md_read", "*")).toBe("allow")
            await create.execute({ file_path: nested, heading: "Guide", content: "Workspace content" } as never, context)
            expect(readFileSync(nested, "utf8")).toContain("Workspace content")
            const result = JSON.parse(await read.execute({ file_path_glob: "docs/guide.md", max_content_chars: 4000 } as never, context) as string)
            expect(JSON.stringify(result)).toContain("Workspace content")

            const blockedWrite = JSON.parse(await create.execute({ file_path: external, heading: "Blocked" } as never, context) as string)
            const blockedRead = JSON.parse(await read.execute({ file_path_glob: external } as never, context) as string)
            expect(blockedWrite.error).toContain("External access denied")
            expect(blockedRead.error).toContain("External access denied")
            expect(readFileSync(external, "utf8")).toBe("# External\n")
        } finally {
            if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previousConfig
            rmSync(root, { recursive: true, force: true })
        }
    })

    test("execute-document delegates scoped research and owns root edits", () => {
        const agent = buildV2Agents(createPlatformCapabilities("linux"))["execute-document"]
        for (const child of ["query-code", "query-text"]) {
            expect(permissionEffect(agent?.permissions, "subagent", child)).toBe("allow")
        }
        for (const child of ["auto-author", "execute-code", "document-code"]) expect(permissionEffect(agent?.permissions, "subagent", child)).toBe("deny")
        for (const skill of ["author-readme", "author-rules"]) expect(permissionEffect(agent?.permissions, "skill", skill)).toBe("allow")
        expect(permissionEffect(agent?.permissions, "skill", "author-agent")).toBe("deny")
        for (const action of ["autocode_md_read", "autocode_md_update", "autocode_md_create"]) {
            expect(permissionEffect(agent?.permissions, action, "*")).toBe("allow")
        }
        const prompt = agent?.prompt ?? ""
        expect(prompt).toContain("You directly read, create, and edit only `AGENTS.md` and `README.md` in cwd; NEVER create or edit other documents")
        expect(prompt).toContain("Compose/Update README.md in cwd")
        expect(prompt).toContain("Update AGENTS.md in cwd")
        expect(prompt).not.toMatch(/before each assignment or recommendation/i)
    })

    test("removed document-agents cannot be delegated to by documentation workers", () => {
        const agents = buildV2Agents(createPlatformCapabilities("linux"))
        expect(agents["document-agents"]).toBeUndefined()
        for (const name of ["execute-document", "auto-author"]) {
            expect(permissionEffect(agents[name]?.permissions, "subagent", "document-agents")).toBe("deny")
        }
    })

    test("buildAgents registers capability-aware OS prompts", () => {
        for (const [capabilities, wrongShellGuidance] of [
            [createPlatformCapabilities("linux"), /running on windows/i],
            [createPlatformCapabilities("win32", {}), /always use the `bash` tool/i],
            [createPlatformCapabilities("win32", { PSModulePath: "present" }), /`cmd\.exe`/i],
        ] as const) {
            const agents = buildAgents(capabilities)

            expect(agents["execute-os"]?.prompt).toContain(buildExecuteOsPrompt(capabilities))
            expect(agents["query-os"]?.prompt).toContain(queryOsPrompt(capabilities))
            expect(agents["execute-os"]?.prompt).toBeTruthy()
            expect(agents["query-os"]?.prompt).toBeTruthy()
            expect(agents["execute-os"]?.prompt).not.toMatch(wrongShellGuidance)
            expect(agents["query-os"]?.prompt).not.toMatch(wrongShellGuidance)

            if (capabilities.isWindows) {
                expect(agents["execute-sandbox"]).toBeUndefined()
            }
        }

        const sandboxAgents = buildAgents(createPlatformCapabilities("linux"))
        expect(sandboxAgents["execute-sandbox"]?.prompt).toContain(buildExecuteOsPrompt({ isWindows: false, commandEnvironment: "linux" }))
        expect(sandboxAgents["execute-sandbox"]?.prompt).not.toMatch(/running on windows|cmd\.exe|powershell/i)
    })

    test("buildAgents removes sandbox agents, permissions, tasks, and guidance on Windows", () => {
        const agents = buildAgents(createPlatformCapabilities("win32"))

        expect(agents["execute-sandbox"]).toBeUndefined()
        for (const agent of Object.values(agents)) {
            for (const toolName of sandboxToolNames) {
                expect(permissionRule(agent.permission, toolName)).toBeUndefined()
            }

            const taskPermission = permissionRule(agent.permission, "task")
            const taskRules = typeof taskPermission === "object" && taskPermission !== null ? taskPermission as Record<string, unknown> : undefined
            expect(taskRules?.["execute-sandbox"]).toBeUndefined()
            expect(`${agent.description ?? ""}\n${agent.prompt ?? ""}`).not.toContain("execute-sandbox")
            expect(`${agent.description ?? ""}\n${agent.prompt ?? ""}`).not.toContain("autocode_sandbox")
        }

        for (const agentName of ["auto-review-api", "auto-review-ui", "auto-troubleshoot", "execute-script", "assist"] as const) {
            expect(agents[agentName]).toBeDefined()
            expect(permissionRule(agents[agentName]?.permission, "task")).not.toEqual(expect.objectContaining({ "execute-sandbox": "allow" }))
        }
    })

    test("preserves Windows external-directory rules while removing sandbox permissions", () => {
        const agents = applyExternalDirectoryPolicy({
            windows: {
                permission: {
                    autocode_sandbox_cli: "allow",
                    external_directory: "ask",
                    question: "allow",
                },
            },
        }, [{ action: "external_directory", resource: "C:\\Dev\\**", effect: "allow" }])
        const windowsAgents = applyWindowsSandboxPolicy(agents, createPlatformCapabilities("win32"))
        const permission = windowsAgents.windows?.permission
        const externalDirectoryRules = permissionRule(permission, "external_directory")

        expect(Array.isArray(externalDirectoryRules)).toBe(true)
        expect(permissionRule(permission, "autocode_sandbox_cli")).toBeUndefined()
        expect(matchExternalDirectoryAction(externalDirectoryRules as PermissionRule[], "c:/dev/src/file.ts")).toBe("allow")
    })

    test("buildAgents keeps sandbox registrations and guidance on Linux", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)

        expect(agents["execute-sandbox"]).toBeDefined()
        for (const toolName of ["autocode_sandbox_edit", "autocode_sandbox_glob", "autocode_sandbox_grep", "autocode_sandbox_read"]) {
            expect(permissionRule(agents["execute-sandbox"]?.permission, toolName)).toBe("allow")
        }
        expect(permissionRule(agents["execute-sandbox"]?.permission, "autocode_sandbox_copy")).toEqual({ sandbox_target: "allow", local_target: "allow" })
        for (const agentName of ["auto-review-api", "auto-review-ui", "auto-troubleshoot"] as const) {
            expect(permissionRule(agents[agentName]?.permission, "task")).toEqual(expect.objectContaining({ "execute-sandbox": "allow" }))
        }
        expect(agents["execute-sandbox"]?.description).toContain("execute-sandbox")
        expect(agents["auto-troubleshoot"]?.prompt).toContain("sandbox")
    })

    test("allows only primary agents to create sessions", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)

        for (const agentName of ["assist", "advise", "auto", "design"] as const) {
            expect(agents[agentName]?.mode).toBe("primary")
            expect(permissionRule(agents[agentName]?.permission, "autocode_session_create")).toBe("allow")
        }
        for (const [agentName, agent] of Object.entries(agents)) {
            if (primaryAgents.includes(agentName as typeof primaryAgents[number])) continue
            expect(permissionRule(agent.permission, "autocode_session_create")).toBeUndefined()
        }
    })

    test("buildAgents exposes advise as research and manual-guidance primary", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const permission = agents.advise?.permission
        const taskPermission = permissionRule(permission, "task") as Record<string, unknown>
        const skillPermission = permissionRule(permission, "skill") as Record<string, unknown>

        expect(agents.advise?.hidden).toBe(false)
        expect(agents.advise?.mode).toBe("primary")
        expect(agents.advise?.tier).toBe("balanced")
        expect(agents.advise?.prompt).toContain(advisePrompt)
        expect(advisePrompt).toContain("Do not ask user to make a project change until solution is clear")
        expect(advisePrompt).toContain("Discover solution before giving implementation steps")
        expect(permissionRule(permission, "*")).toBe("deny")
        expect(taskPermission).toEqual(expect.objectContaining({
            "*": "deny",
            "query*": "allow",
            "auto-research": "allow",
        }))
        for (const agentName of ["query-code", "query-autocode", "auto-research"]) {
            expect(resolvePermissionRule(taskPermission, agentName)).toBe("allow")
        }
        for (const agentName of ["inquiry-code", "auto-researcher", "execute-code", "execute-*"]) {
            expect(resolvePermissionRule(taskPermission, agentName)).toBe("deny")
        }
        for (const toolName of [
            "write",
            "edit",
            "bash",
            "apply_patch",
        ]) {
            expect(resolvePermissionRule(permissionObject(permission), toolName)).toBe("deny")
        }
        for (const capability of ["question", "autocode_session_create"]) {
            expect(permissionRule(permission, capability)).toBe("allow")
        }
        expect(permissionEffect(agents.advise?.permissions, "external_directory", "/unconfigured/file.md")).toBe("ask")
        expect(skillPermission["author-skill"]).toBeUndefined()
    })

    test("buildAgents exposes spy as visible delegation-only primary", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)
        const spy = agents.spy
        const permission = spy?.permission
        const rules = permissionObject(permission)

        expect(spy?.description).toContain("private information")
        expect(spy?.hidden).toBe(false)
        expect(spy?.mode).toBe("primary")
        expect(spy?.tier).toBe("spy")
        expect(spy?.prompt).toContain(spyPrompt)
        expect(permissionRule(permission, "*")).toBe("deny")
        expect(permissionRule(permission, "task")).toEqual({ "*": "deny", "spy-*": "allow" })
        for (const agentName of ["spy-browser", "spy-db", "spy-files", "spy-git", "spy-memory", "spy-ssh"]) {
            expect(permissionEffect(spy?.permissions, "subagent", agentName)).toBe("allow")
        }
        for (const agentName of ["learn-memory", "query-memory", "execute-code"]) {
            expect(permissionEffect(spy?.permissions, "subagent", agentName)).toBe("deny")
        }
        expect(permissionEffect(spy?.permissions, "read", "*")).toBe("allow")
        expect(permissionEffect(agents["spy-files"]?.permissions, "read", "*")).toBe("allow")
        expect(permissionEffect(agents["spy-memory"]?.permissions, "read", "*")).toBe("allow")
        expect(permissionRule(permission, "autocode_agent_execute")).toBeUndefined()
        expect(permissionRule(permission, "autocode_session_create")).toBeUndefined()
        for (const toolName of ["autocode_ssh_command", "bash", "edit", "execute", "git-commit", "write"]) {
            expect(resolvePermissionRule(rules, toolName)).toBe("deny")
        }
    })

    test("getAgentPermission restricts direct auto execution to assist and auto", () => {
        const capabilities = createPlatformCapabilities("linux")
        const agents = buildAgents(capabilities, {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)
        const advisePermission = getAgentPermission("advise", capabilities)
        const assistTaskPermission = getV2AgentPermission("assist", capabilities)
        const autoTaskPermission = agents.auto?.permissions

        for (const toolName of ["write", "edit", "bash", "apply_patch"]) {
            expect(resolvePermissionRule(permissionObject(advisePermission), toolName)).toBe("deny")
        }
        expect(permissionEffect(assistTaskPermission, "subagent", "assist-browser")).toBe("allow")
        expect(permissionEffect(autoTaskPermission, "subagent", "auto-feature")).toBe("allow")
        for (const [agentName, agent] of Object.entries(agents)) {
            if (agentName === "assist" || agentName === "auto") continue
            if (agent.permission === undefined) continue
            const taskPermission = permissionRule(agent.permission, "task")
            const taskRules = typeof taskPermission === "object" && taskPermission !== null
                ? taskPermission as Record<string, unknown>
                : { "*": "deny" }

            expect(resolvePermissionRule(taskRules, "assist-browser")).toBe("deny")
            expect(resolvePermissionRule(taskRules, "auto-feature")).toBe("deny")
        }
    })

    test("buildAgents exposes execute-rest as REST-only worker and allows supported orchestration tasks to call it", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })

        expect(agents["execute-rest"]?.mode).toBe("subagent")
        expect(agents["execute-rest"]?.hidden).toBe(true)
        expect(agents["execute-rest"]?.tier).toBe("operator")
        expect(agents["execute-rest"]?.temperature).toBe(0.1)
        expect(permissionRule(agents["execute-rest"]?.permission, "*")).toBe("deny")
        for (const toolName of executeRestToolNames) {
            expect(permissionRule(agents["execute-rest"]?.permission, toolName)).toBe("allow")
        }
        expect(permissionRule(agents["execute-rest"]?.permission, "doom_loop")).toBeUndefined()
        expect(agents["execute-rest"]?.prompt).toContain("autocode_rest")
        expect(agents["execute-rest"]?.prompt).toContain("GET, POST, PUT, PATCH, DELETE")
        expect(agents["execute-rest"]?.prompt).toContain("response_id")
        expect(agents["execute-rest"]?.prompt).toContain("Never dump full raw REST result unless user specifically asks")
        expect(agents["execute-rest"]?.prompt).toContain("Caveman English")
        expect(agents["execute-rest"]?.prompt).toContain("ask user confirmation")
        expect(agents["execute-rest"]?.prompt).toContain("Do not leak sensitive headers or body unless user explicitly requested")
        expect(permissionRule(agents["auto-review-api"]?.permission, "task")).toEqual(expect.objectContaining({
            "execute-rest": "allow",
        }))
    })

    test("execute-script permits only managed script workflow tools", () => {
        const permission = getAgentPermission("execute-script", createPlatformCapabilities("linux"))
        const rules = permissionObject(permission)

        expect(permissionRule(permission, "*")).toBe("deny")
        expect(Object.entries(rules)
            .filter(([, action]) => action === "allow")
            .map(([toolName]) => toolName)
            .sort()).toEqual([
                "autocode_script_install",
                "autocode_script_project",
                "autocode_script_run",
                "autocode_script_service",
                "edit",
                "glob",
                "grep",
                "read",
            ])
        for (const toolName of [
            "read",
            "edit",
            "glob",
            "grep",
            "autocode_script_project",
            "autocode_script_install",
            "autocode_script_run",
            "autocode_script_service",
        ]) {
            expect(resolvePermissionRule(rules, toolName)).toBe("allow")
        }
        for (const toolName of [
            "bash",
            "pty",
            "pty_spawn",
            "pty_exec",
            "pty_write",
            ...executeScriptSandboxToolNames,
            "autocode_kill",
            "autocode_process_kill",
            "autocode_ssh_command",
            "autocode_dependencies",
            "list",
            "apply_patch",
            "filesystem",
            "config",
            "autocode_config_read",
            "autocode_config_edit",
            "autocode_config_remove",
            "webfetch",
            "skill",
            "autocode_script_unknown",
            "unknown_tool",
        ]) {
            const rule = resolvePermissionRule(rules, toolName)
            expect(permissionRule(rule, "*") ?? rule).toBe("deny")
        }
    })

    test("buildAgents exposes query-autocode as read-only query worker", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const permission = agents["query-autocode"]?.permission
        const skillPermission = permissionRule(permission, "skill") as Record<string, unknown>

        expect(agents["query-autocode"]?.hidden).toBe(true)
        expect(agents["query-autocode"]?.mode).toBe("subagent")
        expect(agents["query-autocode"]?.prompt).toContain(queryAutocodePrompt)
        expect(permissionRule(permission, "*")).toBe("deny")
        expect(permissionRule(permission, "doom_loop")).toBeUndefined()
        expect(Object.entries(permissionObject(permission))
            .filter(([action]) => action === "*" || queryAutocodeAllowedPermissionKeys.includes(action))
            .map(([action, effect]) => ({ action, resource: "*", effect }))).toEqual([
                { action: "*", resource: "*", effect: "deny" },
                ...queryAutocodeAllowedPermissionKeys.map((action) => ({ action, resource: "*", effect: "allow" })),
            ])
        for (const key of queryAutocodeAllowedPermissionKeys) {
            expect(permissionRule(permission, key)).toBe("allow")
        }
        for (const key of queryAutocodeForbiddenWritePermissionKeys) {
            expect(permissionRule(permission, key)).not.toBe("allow")
        }
        expect(skillPermission["*"]).toBe("deny")
        expect(skillPermission["author*"]).not.toBe("allow")
        expect(Object.entries(skillPermission)
            .filter(([, value]) => value === "allow")
            .map(([key]) => key)
            .sort()).toEqual([...queryAutocodeAllowedSkillNames].sort())
    })

    test("buildAgents exposes query-youtube as hidden caption-only worker with timestamp citations", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const permission = agents["query-youtube"]?.permission
        const rules = permissionObject(permission)

        expect(agents["query-youtube"]?.hidden).toBe(true)
        expect(agents["query-youtube"]?.mode).toBe("subagent")
        expect(agents["query-youtube"]?.prompt).toContain(queryYoutubePrompt)
        expect(permissionRule(permission, "*")).toBe("deny")
        expect(Object.keys(rules).sort()).toEqual(["*", "autocode_youtube_transcribe", "external_directory", "openchamber_memory"])
        expect(Object.entries(rules).filter(([, action]) => action === "allow").map(([key]) => key)).toEqual(["autocode_youtube_transcribe"])
        expect(permissionEffect(agents["query-youtube"]?.permissions, "external_directory", "/unconfigured/file.md")).toBe("ask")
        for (const toolName of [
            "apply_patch",
            "autocode_audio_transcribe",
            "autocode_file_read",
            "autocode_media_transcribe",
            "autocode_rest",
            "autocode_script_run",
            "bash",
            "context7",
            "context7_resolve-library-id",
            "edit",
            "execute",
            "file",
            "ffmpeg",
            "filesystem",
            "glob",
            "grep",
            "lsp",
            "read",
            "search",
            "webfetch",
            "websearch",
            "websearch_query",
            "whisper",
            "write",
        ]) {
            expect(resolvePermissionRule(rules, toolName)).toBe("deny")
        }
    })

    test("buildAgents exposes execute-opencode as scoped OpenCode authoring worker", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const permission = agents["execute-opencode"]?.permission
        const skillPermission = permissionRule(permission, "skill") as Record<string, unknown>

        expect(Object.keys(agents)).toContain("execute-opencode")
        expect(agents["execute-opencode"]).toBeDefined()
        expect(agents["execute-opencode"]?.mode).toBe("subagent")
        expect(agents["execute-opencode"]?.prompt).toContain(executeOpencodePrompt)
        expect(permissionRule(permission, "*")).toBe("deny")
        for (const key of executeOpencodeAllowedPermissionKeys) {
            expect(permissionRule(permission, key)).toBe("allow")
        }
        for (const key of executeOpencodeForbiddenToolKeys) {
            expect(permissionRule(permission, key)).not.toBe("allow")
        }
        expect(skillPermission["*"]).toBe("deny")
        expect(Object.entries(skillPermission)
            .filter(([, value]) => value === "allow")
            .map(([key]) => key)
            .sort()).toEqual([...executeOpencodeAllowedSkillNames].sort())
    })

    test("execute-opencode prompt stays scoped to OpenCode Markdown artifacts", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const prompt = String(agents["execute-opencode"]?.prompt ?? "")

        for (const path of [
            "~/.config/opencode/agents/{name}.md",
            ".opencode/agents/{name}.md",
            "~/.config/opencode/commands/{name}.md",
            ".opencode/commands/{name}.md",
            "~/.config/opencode/skills/{name}/SKILL.md",
            ".opencode/skills/{name}/SKILL.md",
        ]) {
            expect(prompt).toContain(path)
        }
        expect(prompt).toContain("Use lowercase kebab-case names")
        expect(prompt).toContain("Reject unsafe path traversal")
        expect(prompt).toContain("Verify the target path is within the allowed roots before any edit")
        expect(prompt).toContain("Make minimal targeted edits")
        expect(prompt).toContain("You MUST NOT edit source code, scripts, package/config files, or Markdown outside the allowed paths")
    })

    test("buildAgents assigns every registered managed agent its current tier", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true }, configuredManagedAgentTiers)

        for (const [agentName, tier] of Object.entries(managedAgentTiers)) {
            const agent = (agents as Record<string, { tier?: string }>)[agentName]
            if (agent) expect(agent.tier).toBe(tier)
        }
    })

    test("buildAgents registers spy and auto only for their configured tiers", () => {
        const capabilities = createPlatformCapabilities("linux")
        const build = (tiers: Parameters<typeof buildAgents>[3]): ReturnType<typeof buildAgents> => buildAgents(capabilities, {}, undefined, tiers)

        const noTiers = build({})
        expect(noTiers.spy).toBeUndefined()
        expect(noTiers.auto).toBeUndefined()
        expect(noTiers.assist).toBeDefined()

        const balancedOnly = build({ balanced: {} })
        expect(balancedOnly.spy).toBeUndefined()
        expect(balancedOnly.auto).toBeUndefined()

        const spyWithoutModel = build({ spy: {} })
        expect(spyWithoutModel.spy).toBeDefined()
        expect(spyWithoutModel.auto).toBeUndefined()

        const smartOnly = build({ smart: {} })
        expect(smartOnly.spy).toBeUndefined()
        expect(smartOnly.auto).toBeDefined()

        const bothTiers = build({ spy: {}, smart: {} })
        expect(bothTiers.spy).toBeDefined()
        expect(bothTiers.auto).toBeDefined()
    })

    test("execute-rest prompt covers main tool and follow-up saved-response tools", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const prompt = String(agents["execute-rest"]?.prompt ?? "")

        expect(prompt).toContain("Use `autocode_rest` for GET, POST, PUT, PATCH, DELETE")
        expect(prompt).not.toContain("`query`")
        expect(prompt).not.toContain("rest_key")
    })

    test("execute-author prompt learned skill loading guidance is current", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, { platform: "linux", env: {}, bwrapUsable: true })
        const prompts = [String(agents["execute-author"]?.prompt ?? "")]

        for (const prompt of prompts) {
            expect(prompt).toContain("skill")
            expect(prompt).not.toContain("native OpenCode")
            expect(prompt).not.toContain("duplicate-load")
            expect(prompt).not.toContain("already tracks")
            expect(prompt).not.toContain("tracks duplicate")
        }
    })
})

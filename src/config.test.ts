import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { applyExternalDirectoryPolicy, buildAgents, toV2Permissions } from "./agents"
import { collectExternalDirectories, DEFAULT_CREDENTIAL_PROVIDER, loadAutocodeConfig, loadAutocodeConfigDetails, parseGlobalCredentialProfiles, validateGlobalCredentialDocument } from "./config"
import type { ConfigFileSystem, ModelTier, TierConfig } from "./config"
import defaultAutocodeConfig from "./default-autocode.jsonc" with { type: "json" }
import { createPlatformCapabilities } from "./utils/platform"
import { resolveMemoryDirectory, resolveMemoryIndexPath } from "./utils/memory_directory"
import { resolveOpenCodePaths } from "./utils/paths"
import { permissionEffect, type PermissionRule } from "./utils/permissions"
import { readSecureWindowsFile, WINDOWS_SECURE_FILE_MAX_BYTES, writeSecureWindowsFile } from "./credentials/windows-files"

function makeFs(files: Record<string, string>, createdPaths: string[] = [], readPaths: string[] = []): ConfigFileSystem {
    return {
        readFileSync(path: string) {
            readPaths.push(path)
            if (path in files) return files[path]
            const err = new Error("ENOENT") as NodeJS.ErrnoException
            err.code = "ENOENT"
            throw err
        },
        ensureFileSync(path: string, contents: string) {
            if (!(path in files)) {
                files[path] = contents
                createdPaths.push(path)
            }
        },
    }
}

function globalAutocodeConfigPath(): string {
    return resolveOpenCodePaths().globalAutocodeConfigPath
}

function globalOpencodeConfigPath(extension: "json" | "jsonc"): string {
    return join(resolveOpenCodePaths().globalConfigRoot, `opencode.${extension}`)
}

function localAutocodeConfigPath(directory: string): string {
    return join(resolve(directory), ".opencode", "autocode.jsonc")
}

function localOpencodeConfigPath(directory: string, extension: "json" | "jsonc"): string {
    return join(resolve(directory), `opencode.${extension}`)
}

function getPermissionRule(permission: unknown, key: string): unknown {
    if (!permission) return undefined
    if (!Array.isArray(permission)) return (permission as Record<string, unknown>)[key]
    const rules = permission.filter((rule) => rule.action === key)
    if (!rules.length) return undefined
    if (rules.length === 1 && rules[0].resource === "*" && key !== "external_directory" && key !== "subagent") return rules[0].effect
    return Object.fromEntries(rules.map((rule) => [rule.resource, rule.effect]))
}

function getTaskPermissionRule(permission: unknown, key: string): unknown {
    const task = getPermissionRule(permission, Array.isArray(permission) ? "subagent" : "task")
    return typeof task === "object" && task !== null ? (task as Record<string, unknown>)[key] : undefined
}

describe("session config", () => {
    test("defaults and advertises the session create URL", async () => {
        const files: Record<string, string> = {}
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files))

        expect(result.session.create_url).toBe("http://127.0.0.1:3000?session=")
        expect(JSON.parse(files[globalAutocodeConfigPath()]).autocode.session.create_url).toBe("http://127.0.0.1:3000?session=")

        const existing = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {} } }),
        }))
        expect(existing.session.create_url).toBe("http://127.0.0.1:3000?session=")
    })

    test("applies session URL precedence and ignores invalid overrides", async () => {
        const worktree = resolve("/wt")
        const project = resolve("/wt/packages/app")
        const files = {
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {}, session: { create_url: "https://global/?session=" } } }),
            [localAutocodeConfigPath(worktree)]: JSON.stringify({ autocode: { session: { create_url: "https://worktree/?session=" } } }),
            [localAutocodeConfigPath(project)]: JSON.stringify({ autocode: { session: { create_url: "https://project/?session=" } } }),
        }
        expect((await loadAutocodeConfig(worktree, project, makeFs(files))).session.create_url).toBe("https://project/?session=")
        for (const value of [null, 42, "", "  "]) {
            files[localAutocodeConfigPath(project)] = JSON.stringify({ autocode: { session: { create_url: value } } })
            expect((await loadAutocodeConfig(worktree, project, makeFs(files))).session.create_url).toBe("https://worktree/?session=")
        }
    })
})

describe("obsolete skills config", () => {
    test("ignores legacy options without rewriting existing config", async () => {
        const content = JSON.stringify({
            autocode: { skills: { freeze: true, bash: ["legacy"], code: ["legacy"], design: ["legacy"], test: ["legacy"] }, memory: { directory: "custom" } },
        })
        const files = { [globalAutocodeConfigPath()]: content }

        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files))

        expect(result).not.toHaveProperty("skills")
        expect(result.memory.directory).toBe("custom")
        expect(files[globalAutocodeConfigPath()]).toBe(content)
    })
})

describe("memory config", () => {
    test("creates and advertises the default memory directory", async () => {
        const files: Record<string, string> = {}
        const createdPaths: string[] = []
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files, createdPaths))

        expect(result.memory.directory).toBe(".opencode/autocode/memory")
        expect(createdPaths).toEqual([globalAutocodeConfigPath()])
        expect(JSON.parse(files[globalAutocodeConfigPath()]).autocode.memory.directory).toBe(".opencode/autocode/memory")
    })

    test("defaults memory when an existing global config omits it", async () => {
        const content = JSON.stringify({ autocode: { skills: {} } })
        const files = { [globalAutocodeConfigPath()]: content }
        const createdPaths: string[] = []
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files, createdPaths))

        expect(result.memory).toEqual(defaultAutocodeConfig.autocode.memory)
        expect(createdPaths).toEqual([])
        expect(files[globalAutocodeConfigPath()]).toBe(content)
    })

    test.each([".opencode/autocode/memory", ".opencode/memory"])("preserves and resolves explicitly configured memory directory %s", async (directory) => {
        const content = JSON.stringify({ autocode: { skills: {}, memory: { directory } } })
        const files = { [globalAutocodeConfigPath()]: content }
        const createdPaths: string[] = []

        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files, createdPaths))

        expect(result.memory.directory).toBe(directory)
        expect(resolveMemoryDirectory("/project", result.memory.directory)).toBe(`/project/${directory}`)
        expect(resolveMemoryIndexPath("/project", result.memory.directory)).toBe(`/project/${directory}/INDEX.md`)
        const stored = JSON.parse(files[globalAutocodeConfigPath()])
        expect(stored.autocode.memory.directory).toBe(directory)
        expect(stored.autocode.skills).toEqual({})
        expect(createdPaths).toEqual([])
    })

    test.each([".opencode/autocode/memory", ".opencode/memory"])("preserves memory directory %s without rewriting global config", async (directory) => {
        const root = mkdtempSync(join(tmpdir(), "autocode-memory-config-"))
        const previousConfig = process.env.OPENCODE_CONFIG_DIR
        const globalDirectory = join(root, "config")
        const project = join(root, "project")
        try {
            mkdirSync(globalDirectory, { mode: 0o700 })
            mkdirSync(project)
            process.env.OPENCODE_CONFIG_DIR = globalDirectory
            const configPath = join(globalDirectory, "autocode.jsonc")
            const content = JSON.stringify({ autocode: { memory: { directory } } })
            writeFileSync(configPath, content)

            const result = await loadAutocodeConfig(project, project)

            const stored = JSON.parse(readFileSync(configPath, "utf8"))
            expect(result.memory.directory).toBe(directory)
            expect(stored.autocode.memory.directory).toBe(directory)
            expect(readFileSync(configPath, "utf8")).toBe(content)
        } finally {
            if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previousConfig
            rmSync(root, { recursive: true, force: true })
        }
    })

    test("applies global, worktree, and project memory precedence", async () => {
        const worktree = resolve("/wt")
        const project = resolve("/wt/packages/app")
        const files: Record<string, string> = {
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {}, memory: { directory: "global" } } }),
        }

        expect((await loadAutocodeConfig(worktree, project, makeFs(files))).memory.directory).toBe("global")
        files[localAutocodeConfigPath(worktree)] = JSON.stringify({ autocode: { memory: { directory: "worktree" } } })
        expect((await loadAutocodeConfig(worktree, project, makeFs(files))).memory.directory).toBe("worktree")
        files[localAutocodeConfigPath(project)] = JSON.stringify({ autocode: { memory: { directory: "project" } } })
        expect((await loadAutocodeConfig(worktree, project, makeFs(files))).memory.directory).toBe("project")
    })

    test("preserves explicit memory paths without resolving or trimming them", async () => {
        for (const directory of ["/shared/../memory", "../notes/./memory", "C:\\shared\\..\\memory", "\\\\server\\share\\memory", " notes "]) {
            const fs = makeFs({
                [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {}, memory: { directory } } }),
            })
            expect((await loadAutocodeConfig("/wt", "/wt", fs)).memory.directory).toBe(directory)
        }
    })

    test("ignores invalid later memory values without erasing earlier values", async () => {
        const worktree = resolve("/wt")
        const project = resolve("/wt/packages/app")
        for (const memory of [undefined, null, false, [], {}, { directory: null }, { directory: 42 }, { directory: false }, { directory: [] }, { directory: "" }, { directory: " \t\n" }]) {
            const fs = makeFs({
                [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {}, memory: { directory: "global/../memory" } } }),
                [localAutocodeConfigPath(worktree)]: JSON.stringify({ autocode: { memory } }),
                [localAutocodeConfigPath(project)]: JSON.stringify({ autocode: { memory } }),
            })
            expect((await loadAutocodeConfig(worktree, project, fs)).memory.directory).toBe("global/../memory")
        }
    })
})

describe("external directory config", () => {
    test("loadAutocodeConfig creates the missing global config file", async () => {
        const files: Record<string, string> = {}
        const createdPaths: string[] = []

        await loadAutocodeConfig("/wt", "/wt", makeFs(files, createdPaths))

        expect(createdPaths).toEqual([globalAutocodeConfigPath()])
        const content = files[globalAutocodeConfigPath()]
        expect(content).not.toContain('"skills"')
        expect(content).not.toContain('"bash"')
        expect(content).not.toContain('"code"')
        expect(content).not.toContain('"design"')
        expect(content).not.toContain('"test"')
    })

    test("loadAutocodeConfig does not create missing worktree or directory config files", async () => {
        const files: Record<string, string> = {}
        const createdPaths: string[] = []

        await loadAutocodeConfig(resolve("/wt"), resolve("/dir"), makeFs(files, createdPaths))

        expect(createdPaths).toEqual([globalAutocodeConfigPath()])
        expect(files[localAutocodeConfigPath("/wt")]).toBeUndefined()
        expect(files[localAutocodeConfigPath("/dir")]).toBeUndefined()
    })

    test("loadAutocodeConfig returns empty externalDirectories by default", async () => {
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs({}))

        expect(result.externalDirectories).toEqual({})
    })

    test("loadAutocodeConfig keeps external_directory in candidate order and moves overrides last", async () => {
        const fs = makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/global/*", effect: "allow" },
                    { action: "external_directory", resource: "/shared/*", effect: "deny" },
                ],
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/worktree/*", effect: "ask" },
                    { action: "external_directory", resource: "/shared/*", effect: "allow" },
                ],
            }),
            [localAutocodeConfigPath("/dir")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/directory/*", effect: "deny" }],
            }),
        })

        const result = await loadAutocodeConfig(resolve("/wt"), resolve("/dir"), fs)

        expect(result.externalDirectories).toEqual({
            "/global/*": "allow",
            "/worktree/*": "ask",
            "/shared/*": "allow",
            "/directory/*": "deny",
        })
        expect(Object.keys(result.externalDirectories)).toEqual([
            "/global/*",
            "/worktree/*",
            "/shared/*",
            "/directory/*",
        ])
    })

    test("loadAutocodeConfig merges V2 external_directory rules from four sources in precedence order", async () => {
        const fs = makeFs({
            [globalOpencodeConfigPath("jsonc")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/global-opencode/*", effect: "allow" },
                    { action: "external_directory", resource: "/shared/*", effect: "deny" },
                ],
            }),
            [globalAutocodeConfigPath()]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/global-autocode/*", effect: "ask" },
                    { action: "external_directory", resource: "/shared/*", effect: "allow" },
                ],
            }),
            [localOpencodeConfigPath("/wt", "json")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/local-opencode/*", effect: "deny" },
                    { action: "external_directory", resource: "/shared/*", effect: "ask" },
                ],
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/local-autocode/*", effect: "allow" },
                    { action: "external_directory", resource: "/shared/*", effect: "deny" },
                ],
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.externalDirectories).toEqual({
            "/global-opencode/*": "allow",
            "/global-autocode/*": "ask",
            "/local-opencode/*": "deny",
            "/local-autocode/*": "allow",
            "/shared/*": "deny",
        })
        expect(Object.keys(result.externalDirectories)).toEqual([
            "/global-opencode/*",
            "/global-autocode/*",
            "/local-opencode/*",
            "/local-autocode/*",
            "/shared/*",
        ])
    })

    test("loadAutocodeConfig prefers opencode.jsonc V2 rules over opencode.json", async () => {
        const fs = makeFs({
            [globalOpencodeConfigPath("jsonc")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/global-jsonc/*", effect: "allow" }],
            }),
            [globalOpencodeConfigPath("json")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/global-json/*", effect: "deny" }],
            }),
            [localOpencodeConfigPath("/wt", "jsonc")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/local-jsonc/*", effect: "ask" }],
            }),
            [localOpencodeConfigPath("/wt", "json")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/local-json/*", effect: "deny" }],
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.externalDirectories).toEqual({
            "/global-jsonc/*": "allow",
            "/local-jsonc/*": "ask",
        })
    })

    test("loadAutocodeConfig discovers sibling global configs under OPENCODE_CONFIG_DIR", async () => {
        const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
        const originalXdgConfigHome = process.env.XDG_CONFIG_HOME
        const configRoot = resolve("/override/OpenCode Config")
        process.env.OPENCODE_CONFIG_DIR = configRoot
        process.env.XDG_CONFIG_HOME = "/ignored-xdg"

        try {
            const fs = makeFs({
                [join(configRoot, "opencode.json")]: JSON.stringify({ permissions: [{ action: "external_directory", resource: "/json/*", effect: "deny" }] }),
                [join(configRoot, "opencode.jsonc")]: JSON.stringify({ permissions: [{ action: "external_directory", resource: "/jsonc/*", effect: "allow" }] }),
                [join(configRoot, "autocode.jsonc")]: JSON.stringify({ permissions: [{ action: "external_directory", resource: "/autocode/*", effect: "ask" }] }),
            })

            const result = await loadAutocodeConfig("/wt", "/wt", fs)

            expect(result.externalDirectories).toEqual({ "/jsonc/*": "allow", "/autocode/*": "ask" })
        } finally {
            if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = originalConfigDir

            if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
            else process.env.XDG_CONFIG_HOME = originalXdgConfigHome
        }
    })

    test("loadAutocodeConfig ignores invalid external_directory actions", async () => {
        const fs = makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/allowed/*", effect: "allow" },
                    { action: "external_directory", resource: "/invalid/*", effect: "maybe" },
                ],
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.externalDirectories).toEqual({
            "/allowed/*": "allow",
        })
    })

    test("loadAutocodeConfig ignores singular legacy external_directory object rules", async () => {
        const fs = makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permission: {
                    external_directory: {
                        "/native/*": "allow",
                    },
                },
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.externalDirectories).toEqual({})
    })

    test("loadAutocodeConfig ignores singular legacy external_directory string rules", async () => {
        const fs = makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permission: {
                    external_directory: "ask",
                },
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.externalDirectories).toEqual({})
    })

    test("loadAutocodeConfig loads ancestor configs upward with closer directory overrides", async () => {
        const fs = makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/shared/*", effect: "deny" },
                    { action: "external_directory", resource: "/worktree/*", effect: "allow" },
                ],
            }),
            [localAutocodeConfigPath("/wt/packages")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/packages/*", effect: "ask" },
                    { action: "external_directory", resource: "/shared/*", effect: "allow" },
                ],
            }),
            [localAutocodeConfigPath("/wt/packages/app")]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/app/*", effect: "allow" },
                    { action: "external_directory", resource: "/shared/*", effect: "ask" },
                ],
            }),
        })

        const result = await loadAutocodeConfig(resolve("/wt"), resolve("/wt/packages/app"), fs)

        expect(result.externalDirectories).toEqual({
            "/worktree/*": "allow",
            "/packages/*": "ask",
            "/app/*": "allow",
            "/shared/*": "ask",
        })
    })

    test("loadAutocodeConfig reads exact outside directory config without unrelated parents", async () => {
        const outsideParentConfigPath = localAutocodeConfigPath("/outside")
        const readPaths: string[] = []
        const fs = makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/global/*", effect: "allow" }],
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/worktree/*", effect: "ask" }],
            }),
            [outsideParentConfigPath]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/outside-parent/*", effect: "deny" }],
            }),
            [localAutocodeConfigPath("/outside/project")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/outside-project/*", effect: "allow" }],
            }),
        }, [], readPaths)

        const result = await loadAutocodeConfig(resolve("/wt"), resolve("/outside/project"), fs)

        expect(result.externalDirectories).toEqual({
            "/global/*": "allow",
            "/worktree/*": "ask",
            "/outside-project/*": "allow",
        })
        expect(result.externalDirectories["/outside-parent/*"]).toBeUndefined()
        expect(readPaths).not.toContain(outsideParentConfigPath)
    })

    test("collectExternalDirectories reads only ordered V2 external_directory rules", () => {
        expect(collectExternalDirectories([
            { action: "external_directory", resource: "*", effect: "ask" },
            { action: "external_directory", resource: "/allowed/*", effect: "deny" },
            { action: "subagent", resource: "/allowed/*", effect: "allow" },
            { action: "external_directory", resource: "/allowed/*", effect: "allow" },
        ])).toEqual({ "*": "ask", "/allowed/*": "allow" })
        expect(collectExternalDirectories({ external_directory: "allow" })).toBeUndefined()
    })

    test("loadAutocodeConfig retains repeated V2 rules and final wildcard denial", async () => {
        const rules: PermissionRule[] = [
            { action: "external_directory", resource: "/shared/*", effect: "allow" },
            { action: "external_directory", resource: "/shared/*", effect: "ask" },
            { action: "external_directory", resource: "*", effect: "deny" },
        ]
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({ permissions: rules }),
        }))

        expect(result.externalDirectoryPermissions).toEqual(rules)
    })

    test("existing local files still override global config", async () => {
        const fs = makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({
                permissions: [
                    { action: "external_directory", resource: "/shared/*", effect: "deny" },
                    { action: "external_directory", resource: "/global/*", effect: "allow" },
                ],
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/shared/*", effect: "allow" }],
            }),
            [localAutocodeConfigPath("/dir")]: JSON.stringify({
                permissions: [{ action: "external_directory", resource: "/shared/*", effect: "ask" }],
            }),
        })

        const result = await loadAutocodeConfig(resolve("/wt"), resolve("/dir"), fs)

        expect(result.externalDirectories).toEqual({
            "/global/*": "allow",
            "/shared/*": "ask",
        })
    })

    test("buildAgents applies centralized rules from original actions and question ask capability", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {
            "/allowed/*": "allow",
            "/review/*": "ask",
            "/blocked/*": "deny",
        })
        expect(getPermissionRule(agents.design?.permissions, "external_directory")).toEqual({
            "*": "ask",
            "/allowed/*": "allow",
            "/review/*": "ask",
            "/blocked/*": "deny",
        })
        expect(getPermissionRule(agents["execute-os"]?.permissions, "external_directory")).toEqual({
            "*": "allow",
            "/allowed/*": "allow",
            "/review/*": "deny",
            "/blocked/*": "deny",
        })
        expect(getPermissionRule(agents.assist?.permissions, "external_directory")).toEqual({
            "*": "ask",
            "/allowed/*": "allow",
            "/review/*": "ask",
            "/blocked/*": "deny",
        })
        expect(getPermissionRule(agents["query-code"]?.permissions, "external_directory")).toEqual({
            "*": "ask",
            "/allowed/*": "allow",
            "/review/*": "deny",
            "/blocked/*": "deny",
        })
    })

    test("applyExternalDirectoryPolicy normalizes allow ask and deny by question permission", () => {
        const agents = applyExternalDirectoryPolicy({
            question_allow: {
                permission: {
                    external_directory: "ask",
                    question: "allow",
                },
            },
            question_ask: {
                permission: {
                    external_directory: "ask",
                    question: "ask",
                },
            },
            question_deny: {
                permission: {
                    external_directory: "ask",
                    question: "deny",
                },
            },
            action_allow: {
                permission: {
                    external_directory: "allow",
                },
            },
            action_deny: {
                permission: {
                    external_directory: "deny",
                    question: "allow",
                },
            },
            object_rules: {
                permission: {
                    external_directory: {
                        "*": "ask",
                        "/source-allow/*": "allow",
                        "/source-deny/*": "deny",
                    },
                },
            },
        }, {
            "/configured-allow/*": "allow",
            "/configured-ask/*": "ask",
            "/configured-deny/*": "deny",
        })

        expect(getPermissionRule(agents.question_allow?.permission, "external_directory")).toEqual({
            "*": "ask",
            "/configured-allow/*": "allow",
            "/configured-ask/*": "ask",
            "/configured-deny/*": "deny",
        })
        expect(getPermissionRule(agents.question_ask?.permission, "external_directory")).toEqual({
            "*": "ask",
            "/configured-allow/*": "allow",
            "/configured-ask/*": "ask",
            "/configured-deny/*": "deny",
        })
        expect(getPermissionRule(agents.question_deny?.permission, "external_directory")).toEqual({
            "*": "deny",
            "/configured-allow/*": "allow",
            "/configured-ask/*": "deny",
            "/configured-deny/*": "deny",
        })
        expect(getPermissionRule(agents.action_allow?.permission, "external_directory")).toEqual({
            "*": "allow",
            "/configured-allow/*": "allow",
            "/configured-ask/*": "deny",
            "/configured-deny/*": "deny",
        })
        expect(getPermissionRule(agents.action_deny?.permission, "external_directory")).toEqual([
            { action: "external_directory", resource: "*", effect: "ask" },
            { action: "external_directory", resource: "/configured-allow/*", effect: "allow" },
            { action: "external_directory", resource: "/configured-ask/*", effect: "ask" },
            { action: "external_directory", resource: "/configured-deny/*", effect: "deny" },
            { action: "external_directory", resource: "*", effect: "deny" },
        ])
        const actionDenyRules = toV2Permissions(agents.action_deny?.permission)
        expect(permissionEffect(actionDenyRules, "external_directory", "/configured-allow/file.md")).toBe("deny")
        expect(getPermissionRule(agents.object_rules?.permission, "external_directory")).toEqual({
            "*": "deny",
            "/source-allow/*": "allow",
            "/source-deny/*": "deny",
            "/configured-allow/*": "allow",
            "/configured-ask/*": "deny",
            "/configured-deny/*": "deny",
        })
    })
})

describe("sandbox config", () => {
    test("loadAutocodeConfig parses hidden sandbox sync and distro cache config", async () => {
        for (const syncMethod of ["auto", "overlayfs", "reflink", "copy"] as const) {
            const fs = makeFs({
                [localAutocodeConfigPath("/wt")]: JSON.stringify({
                    autocode: {
                        sandbox: {
                            sync_method: syncMethod,
                            distro: {
                                cache_path: "/shared/autocode-distros",
                                expire: "1 month",
                            },
                        },
                    },
                }),
            })

            const result = await loadAutocodeConfig("/wt", "/wt", fs)

            expect(result.sandbox).toEqual({ sync_method: syncMethod, distro_cache_path: "/shared/autocode-distros", distro_expire: "1 month" })
        }
    })

    test("loadAutocodeConfig ignores invalid sandbox sync config and keeps absent default empty", async () => {
        const absent = await loadAutocodeConfig("/wt", "/wt", makeFs({}))
        const invalid = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: {
                    sandbox: {
                        sync_method: "rsync",
                        distro: {
                            cache_path: 123,
                            expire: false,
                        },
                    },
                },
            }),
        }))

        expect(absent.sandbox).toEqual({})
        expect(invalid.sandbox).toEqual({})
    })

    test("closer sandbox config overrides global values without exposing tool schema settings", async () => {
        const fs = makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({
                autocode: { sandbox: { sync_method: "copy", distro: { cache_path: "/global/cache", expire: "never" } } },
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: { sandbox: { sync_method: "reflink", distro: { cache_path: "/worktree/cache" } } },
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)

        expect(result.sandbox).toEqual({ sync_method: "reflink", distro_cache_path: "/worktree/cache", distro_expire: "never" })
    })
})

describe("agent workflow wiring", () => {
    const legacyAgentIds = [
        "assist_browser", "auto_author", "auto_design", "auto_feature", "auto_general", "auto_refactor", "auto_research", "auto_test", "auto_troubleshoot",
        "document_agents", "document_conventions", "document_code", "document_env", "document_install", "document_prd", "document_ux",
        "execute_author", "execute_code", "execute_config", "execute_debug", "execute_document", "execute_excel", "execute_opencode", "execute_os", "execute_rest", "execute_sandbox", "execute_script", "execute_ssh",
        "query_autocode", "query_browser", "query_code", "query_config", "query_db", "query_excel", "query_git", "query_os", "query_skills", "query_ssh", "query_text", "query_web", "query_youtube",
    ] as const

    test("keeps canonical auto and assist agents without removed workflow variants", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, undefined, { balanced: {}, smart: {} })

        expect(agents.auto).toBeDefined()
        expect(agents.assist).toBeDefined()
        for (const agentId of legacyAgentIds) expect(agents[agentId]).toBeUndefined()
    })

    test("keeps current canonical permissions on primary workflow agents", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"), {}, undefined, { balanced: {}, smart: {} })

        expect(getTaskPermissionRule(agents.assist?.permissions, "auto*")).toBe("deny")
        expect(getTaskPermissionRule(agents.auto?.permissions, "auto-*")).toBe("allow")
        expect(getPermissionRule(agents.assist?.permissions, "question")).toBe("allow")
        expect(getPermissionRule(agents.auto?.permissions, "question")).toBeUndefined()
    })

    test("does not register legacy act or ask primary agents", () => {
        const agents = buildAgents(createPlatformCapabilities("linux"))

        expect(agents.act).toBeUndefined()
        expect(agents.ask).toBeUndefined()
    })
})

describe("model tier config", () => {
    test("loadAutocodeConfig accepts directly configured spy tier", async () => {
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: { tiers: { spy: { model: "openai/gpt-spy", variant: "strict" } } },
            }),
        }))

        expect(result.tiers.spy).toEqual({ model: "openai/gpt-spy", variant: "strict" })
    })

    test("loadAutocodeConfig selects spy tier from configured provider", async () => {
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: {
                    tier: "openai",
                    tiers: { openai: { spy: { model: "openai/gpt-spy" } } },
                },
            }),
        }))

        expect(result.tiers.spy).toEqual({ model: "openai/gpt-spy" })
    })

    test("loadAutocodeConfig ignores legacy spy model and variant aliases", async () => {
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs({
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: {
                    model: { spy: "openai/gpt-spy" },
                    variant: { spy: "strict" },
                },
            }),
        }))

        expect(result.tiers.spy).toBeUndefined()
    })

    test("ignores legacy-only tier maps for all seven tiers without rewriting them", async () => {
        const tiers = ["cheap", "fast", "operator", "context", "balanced", "smart", "spy"] as const
        const model = Object.fromEntries(tiers.map((tier) => [tier, `legacy/${tier}`]))
        const variant = Object.fromEntries(tiers.map((tier) => [tier, `legacy-${tier}`]))
        const global = JSON.stringify({ autocode: { skills: {}, model, variant } })
        const local = JSON.stringify({ autocode: { model, variant } })
        const files = { [globalAutocodeConfigPath()]: global, [localAutocodeConfigPath("/wt")]: local }
        const result = await loadAutocodeConfig("/wt", "/wt", makeFs(files))

        expect(result.tiers).toEqual({})
        expect(files[globalAutocodeConfigPath()]).toBe(global)
        expect(files[localAutocodeConfigPath("/wt")]).toBe(local)
    })

    test("merges modern direct and named fields across layers despite legacy keys", async () => {
        const files = {
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { skills: {}, model: { cheap: "legacy/global" },
                tiers: { cheap: { model: "direct/global" }, ready: { fast: { model: "named/fast" } } } } }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({ autocode: { variant: { cheap: "legacy" },
                tiers: { cheap: { variant: "direct-variant" }, ready: { fast: { variant: "named-variant" } } } } }),
            [localAutocodeConfigPath("/wt/app")]: JSON.stringify({ autocode: { tier: "ready", model: { fast: "legacy/fast" } } }),
        }
        const result = await loadAutocodeConfig("/wt", "/wt/app", makeFs(files))

        expect(result.tiers).toEqual({
            cheap: { model: "direct/global", variant: "direct-variant" },
            fast: { model: "named/fast", variant: "named-variant" },
        })
    })

    test("loadAutocodeConfig reapplies selected provider tiers after direct merges", async () => {
        const fs = makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({
                autocode: {
                    tier: "anthropic",
                    tiers: {
                        anthropic: {
                            context: { model: "anthropic/claude-opus-4-5", variant: "standard" },
                            operator: { model: "anthropic/claude-sonnet-4-5", variant: "standard" },
                        },
                    },
                },
            }),
            [localAutocodeConfigPath("/wt")]: JSON.stringify({
                autocode: {
                    tiers: {
                        context: { model: "openai/gpt-5-context", variant: "high" },
                        anthropic: {
                            context: { variant: "thinking" },
                        },
                    },
                },
            }),
        })

        const result = await loadAutocodeConfig("/wt", "/wt", fs)
        
        expect(result.tiers).toEqual({
            context: { model: "anthropic/claude-opus-4-5", variant: "thinking" },
            operator: { model: "anthropic/claude-sonnet-4-5", variant: "standard" },
        })
    })
})

describe("credential config policy", () => {
    const providers = ["auto", "text", "windows", "linux"] as const
    const canary = "credential-policy-canary-never-echo"
    const invalidGlobalPolicyMessage = "autocode: invalid global autocode.jsonc credentials policy; supported autocode.credentials.provider values: auto, text, windows, linux"
    const ignoredPolicyLocations = ["root", "nested", "both"] as const
    const worktree = resolve("/wt")
    const ancestor = resolve("/wt/packages")
    const directory = resolve("/wt/packages/app")
    const ignoredSources: [string, () => string][] = [
        ["global opencode.json", (): string => globalOpencodeConfigPath("json")],
        ["global opencode.jsonc", (): string => globalOpencodeConfigPath("jsonc")],
        ["worktree autocode.jsonc", (): string => localAutocodeConfigPath(worktree)],
        ["ancestor autocode.jsonc", (): string => localAutocodeConfigPath(ancestor)],
        ["directory autocode.jsonc", (): string => localAutocodeConfigPath(directory)],
        ["worktree opencode.json", (): string => localOpencodeConfigPath(worktree, "json")],
        ["worktree opencode.jsonc", (): string => localOpencodeConfigPath(worktree, "jsonc")],
        ["ancestor opencode.json", (): string => localOpencodeConfigPath(ancestor, "json")],
        ["ancestor opencode.jsonc", (): string => localOpencodeConfigPath(ancestor, "jsonc")],
        ["directory opencode.json", (): string => localOpencodeConfigPath(directory, "json")],
        ["directory opencode.jsonc", (): string => localOpencodeConfigPath(directory, "jsonc")],
    ]
    const defaultConfigs: [string, unknown][] = [
        ["missing global config", undefined],
        ["empty global object", {}],
        ["omitted credentials", { autocode: {} }],
        ["empty credentials object", { autocode: { credentials: {} } }],
    ]
    const invalidCredentials: [string, unknown][] = [
        ["native provider", { provider: "native" }],
        ["legacy plaintext provider", { provider: "plaintext" }],
        ["legacy Windows provider", { provider: "windows-credential-manager" }],
        ["legacy Linux provider", { provider: "linux-secret-service" }],
        ["null provider", { provider: null }],
        ["empty provider", { provider: "" }],
        ["number provider", { provider: 42 }],
        ["boolean provider", { provider: false }],
        ["array provider", { provider: [] }],
        ["object provider", { provider: {} }],
        ["case-mismatched provider", { provider: "AUTO" }],
        ["padded provider", { provider: " plaintext " }],
        ["unknown provider", { provider: canary }],
        ["null credentials", null],
        ["array credentials", []],
        ["array of policies", [{ provider: "auto" }]],
        ["string credentials", "plaintext"],
        ["empty string credentials", ""],
        ["number credentials", 42],
        ["boolean credentials", false],
        ["path-only credentials", { path: canary }],
        ["helper-only credentials", { helper: canary }],
        ["unknown property", { [canary]: "auto" }],
        ["provider with path", { provider: "auto", path: canary }],
        ["provider with helper", { provider: "auto", helper: canary }],
        ["provider with unknown property", { provider: "auto", [canary]: canary }],
    ]
    const autocodeBranches: [string, Record<string, unknown>, Partial<Record<ModelTier, TierConfig>>][] = [
        ["noncredential settings", {}, {}],
        ["direct tiers", { tiers: { spy: { model: "global/spy", variant: "global" } } }, { spy: { model: "global/spy", variant: "global" } }],
        ["selected provider tiers", { tier: "configured", tiers: { configured: { spy: { model: "global/spy", variant: "global" } } } }, { spy: { model: "global/spy", variant: "global" } }],
        ["tier-only selection", { tier: "configured" }, { spy: { model: "opencode/spy", variant: "opencode" } }],
        ["legacy aliases", { model: { spy: "legacy/spy" }, variant: { spy: "legacy" } }, {}],
    ]

    async function withCredentialFixture(run: (project: string) => Promise<void>, privateConfig: boolean = false): Promise<void> {
        const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
        const originalXdgConfigHome = process.env.XDG_CONFIG_HOME
        const owned = mkdtempSync(join(tmpdir(), "autocode-config-policy-"))

        try {
            const globalDirectory = join(owned, "global")
            const projectDirectory = join(owned, "project")
            if (privateConfig && process.platform === "win32") {
                const initializer = join(globalDirectory, "fixture-init")
                await writeSecureWindowsFile(initializer, "", 1)
                rmSync(initializer)
            } else {
                mkdirSync(globalDirectory, { mode: 0o700 })
            }
            mkdirSync(projectDirectory)
            process.env.OPENCODE_CONFIG_DIR = globalDirectory
            process.env.XDG_CONFIG_HOME = join(owned, "xdg")
            await run(projectDirectory)
        } finally {
            if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = originalConfigDir

            if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
            else process.env.XDG_CONFIG_HOME = originalXdgConfigHome

            rmSync(owned, { recursive: true, force: true })
        }

        expect(existsSync(owned)).toBe(false)
    }

    test.each(defaultConfigs)("loadAutocodeConfig defaults credentials to text for %s", async (_label: string, config: unknown): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const files: Record<string, string> = {}
            if (config !== undefined) files[globalAutocodeConfigPath()] = JSON.stringify(config)

            const result = await loadAutocodeConfig(worktree, directory, makeFs(files))

            expect(result.credentials).toEqual(defaultAutocodeConfig.autocode.credentials)
        })
    })

    test("uses bundled credentials for initialization, omitted policies, and generated config", async (): Promise<void> => {
        expect(defaultAutocodeConfig.autocode.credentials.provider).toBe("text")
        expect(DEFAULT_CREDENTIAL_PROVIDER).toBe(defaultAutocodeConfig.autocode.credentials.provider)
        expect(validateGlobalCredentialDocument({})).toEqual(defaultAutocodeConfig.autocode.credentials)
        expect(validateGlobalCredentialDocument({ autocode: { credentials: {} } })).toEqual(defaultAutocodeConfig.autocode.credentials)

        const files: Record<string, string> = {}
        const generated = await loadAutocodeConfig(worktree, directory, makeFs(files))
        expect(JSON.parse(files[globalAutocodeConfigPath()])).toEqual(defaultAutocodeConfig)
        expect(generated.credentials).toEqual(defaultAutocodeConfig.autocode.credentials)

        const absentFs = makeFs({})
        absentFs.ensureFileSync = (): void => {}
        const initialized = await loadAutocodeConfig(worktree, directory, absentFs)
        expect(initialized.credentials).toEqual(defaultAutocodeConfig.autocode.credentials)
        expect(initialized.memory).toEqual(defaultAutocodeConfig.autocode.memory)
        expect(initialized.session).toEqual(defaultAutocodeConfig.autocode.session)
    })

    test("detailed resolution uses bundled defaults without creating global config", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(details.config?.credentials).toEqual(defaultAutocodeConfig.autocode.credentials)
            expect(details.config?.memory).toEqual(defaultAutocodeConfig.autocode.memory)
            expect(details.config?.session).toEqual(defaultAutocodeConfig.autocode.session)
            expect(existsSync(globalAutocodeConfigPath())).toBe(false)
        })
    })

    test("detailed resolution traces nested global credentials and reports invalid policies", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const path = globalAutocodeConfigPath()
            writeFileSync(path, JSON.stringify({ autocode: { credentials: { provider: "linux" } } }), { mode: 0o600 })
            const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(details.config?.credentials).toEqual({ provider: "linux" })
            expect(details.trace).toContainEqual({
                target: ["credentials", "provider"],
                action: "set",
                origin: { file: resolve(path), path: ["autocode", "credentials", "provider"] },
            })

            writeFileSync(path, JSON.stringify({ autocode: { credentials: {} } }))
            const defaults = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(defaults.config?.credentials).toEqual(defaultAutocodeConfig.autocode.credentials)
            expect(defaults.trace).toContainEqual({
                target: ["credentials", "provider"],
                action: "clear",
                cause: { file: resolve(path), path: ["autocode", "credentials"] },
            })

            for (const document of [{ autocode: { credentials: { provider: "invalid" } } }, { credentials: { provider: "invalid" } }]) {
                writeFileSync(path, JSON.stringify(document))
                const invalid = await loadAutocodeConfigDetails({ worktree: project, directory: project })
                expect(invalid.failure).toEqual({ kind: "invalid", file: resolve(path) })
                expect(invalid.config).toBeUndefined()
            }
        })
    })

    test("validates global profile branches without placing their values in the trace", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const path = globalAutocodeConfigPath()
            const credentials = {
                provider: "text",
                text: { db: { PROFILE: { connection: "db", password: canary } } },
                windows: { ssh: { PROFILE: { host: "host" } } },
                linux: { rest: { PROFILE: {} } },
            }
            const contents = JSON.stringify({ autocode: { credentials } })
            if (process.platform === "win32") {
                await writeSecureWindowsFile(path, contents, WINDOWS_SECURE_FILE_MAX_BYTES)
                expect(await readSecureWindowsFile(path, WINDOWS_SECURE_FILE_MAX_BYTES)).toEqual({ status: "found", contents })
            } else {
                writeFileSync(path, contents, { mode: 0o600 })
                expect(statSync(resolveOpenCodePaths().globalConfigRoot).mode & 0o777).toBe(0o700)
                expect(statSync(path).mode & 0o777).toBe(0o600)
            }
            mkdirSync(join(project, ".opencode"))
            writeFileSync(localAutocodeConfigPath(project), JSON.stringify({
                autocode: { credentials: { provider: "invalid", text: { db: { PROFILE: { wrong: "local" } } } } },
            }))
            const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(details.config?.credentials).toEqual({ provider: "text" })
            expect(JSON.stringify(details)).not.toContain(canary)
            expect(JSON.stringify(details)).not.toContain('"wrong":"local"')
            expect(details.candidates.find((candidate): boolean => candidate.roles.includes("global"))?.state).toBe("unreadable")
            expect(validateGlobalCredentialDocument({ autocode: { credentials } })).toEqual({ provider: "text" })
            const invalid = { ...credentials, windows: { db: { PROFILE: { password: canary } } } }
            expect(() => validateGlobalCredentialDocument({ autocode: { credentials: invalid } })).toThrow(invalidGlobalPolicyMessage)
        }, true)
    }, process.platform === "win32" ? 70_000 : undefined)

    test.skipIf(process.platform === "win32")("allows non-private global config without credential profiles", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const path = globalAutocodeConfigPath()
            writeFileSync(path, JSON.stringify({ autocode: { credentials: { provider: "text" }, memory: { directory: "custom" } } }))
            chmodSync(path, 0o644)
            expect((await loadAutocodeConfig(project, project)).memory.directory).toBe("custom")
            const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(details.config?.credentials.provider).toBe("text")
            expect(details.candidates.find((candidate): boolean => candidate.roles.includes("global"))?.state).toBe("valid")
        })
    })

    test("fails closed for credential branches in injected filesystems", async (): Promise<void> => {
        const error = await loadAutocodeConfig(worktree, directory, makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { credentials: {
                text: { db: { PROFILE: { connection: canary } } },
            } } }),
        })).catch((reason: unknown): unknown => reason)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toContain("not securely readable")
        expect(String(error)).not.toContain(canary)
    })

    test("preserves commas inside credential strings while accepting JSONC trailing commas", (): void => {
        const raw = `{"autocode":{"credentials":{"text":{"db":{"PROFILE":{"connection":"db,}","password":"secret,]",},},},},},}`
        expect(parseGlobalCredentialProfiles(raw).text?.db?.PROFILE).toEqual({ connection: "db,}", password: "secret,]" })
    })

    test.skipIf(process.platform === "win32")("rejects unsafe global files and hides malformed candidate contents", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const path = globalAutocodeConfigPath()
            writeFileSync(path, `{"autocode":{"credentials":{"text":"${canary}"`, { mode: 0o600 })
            const malformed = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(malformed.failure?.kind).toBe("invalid")
            expect(JSON.stringify(malformed)).not.toContain(canary)
            writeFileSync(path, JSON.stringify({ autocode: { credentials: {
                text: { db: { PROFILE: { connection: canary } } },
            } } }))
            chmodSync(path, 0o644)
            const unsafe = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(unsafe.failure?.kind).toBe("unreadable")
            expect(JSON.stringify(unsafe)).not.toContain(canary)
            const error = await loadAutocodeConfig(project, project).catch((reason: unknown): unknown => reason)
            expect(String(error)).not.toContain(canary)
            expect(error).toBeInstanceOf(Error)
        })
    })

    test("global credentials override bundled defaults while local policies remain ignored", async (): Promise<void> => {
        const local = JSON.stringify({ credentials: { provider: "linux" }, autocode: { credentials: { provider: "invalid" } } })
        const files = {
            [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { credentials: { provider: "windows" } } }),
            [localAutocodeConfigPath(directory)]: local,
        }
        expect((await loadAutocodeConfig(worktree, directory, makeFs(files))).credentials).toEqual({ provider: "windows" })

        files[globalAutocodeConfigPath()] = JSON.stringify({ autocode: { credentials: {} } })
        expect((await loadAutocodeConfig(worktree, directory, makeFs(files))).credentials).toEqual(defaultAutocodeConfig.autocode.credentials)
    })

    test.each([...providers])("loadAutocodeConfig accepts nested global provider %s with JSONC comments and trailing commas", async (provider: (typeof providers)[number]): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const fs = makeFs({
                [globalAutocodeConfigPath()]: `{
                    // Only global config controls credential policy.
                    "autocode": {
                        "credentials": {
                            "provider": "${provider}", /* Global policy only. */
                        },
                    },
                }`,
            })

            const result = await loadAutocodeConfig(worktree, directory, fs)

            expect(result.credentials).toEqual({ provider })
        })
    })

    test.each([undefined, ...providers])("loadAutocodeConfig keeps global provider %s despite other config policies and merges unrelated config", async (provider: (typeof providers)[number] | undefined): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const expectedProvider = provider ?? "text"
            for (const [, getPath] of ignoredSources) {
                for (const overrideProvider of providers) {
                    for (const location of ignoredPolicyLocations) {
                        const fs = makeFs({
                            [globalAutocodeConfigPath()]: JSON.stringify({
                                autocode: {
                                    ...(provider === undefined ? {} : { credentials: { provider } }),
                                    tiers: { cheap: { variant: "global" }, spy: { model: "global/spy" } },
                                },
                                permissions: [{ action: "external_directory", resource: "/global/*", effect: "deny" }],
                            }),
                            [getPath()]: JSON.stringify({
                                ...(location === "nested" ? {} : { credentials: { provider: overrideProvider } }),
                                autocode: {
                                    ...(location === "root" ? {} : { credentials: { provider: overrideProvider } }),
                                    tiers: { cheap: { model: "source/cheap" } },
                                },
                                permissions: [{ action: "external_directory", resource: "/source/*", effect: "allow" }],
                            }),
                        })

                        const result = await loadAutocodeConfig(worktree, directory, fs)

                        expect(result.credentials).toEqual({ provider: expectedProvider })
                        expect(result.tiers).toEqual({
                            cheap: { model: "source/cheap", variant: "global" },
                            spy: { model: "global/spy" },
                        })
                        expect(result.externalDirectories).toEqual({ "/global/*": "deny", "/source/*": "allow" })
                    }
                }
            }
        })
    })

    test.each(ignoredSources)("loadAutocodeConfig ignores malformed credentials in %s without dropping other config", async (_label: string, getPath: () => string): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const ignoredCredentials: unknown[] = [
                null,
                [],
                "auto",
                42,
                false,
                { provider: "native" },
                { provider: null },
                { provider: "auto", path: canary, helper: canary },
            ]
            for (const provider of [undefined, ...providers]) {
                for (const credentials of ignoredCredentials) {
                    for (const location of ignoredPolicyLocations) {
                        const fs = makeFs({
                            [globalAutocodeConfigPath()]: JSON.stringify(provider === undefined ? {} : { autocode: { credentials: { provider } } }),
                            [getPath()]: JSON.stringify({
                                ...(location === "nested" ? {} : { credentials }),
                                autocode: {
                                    ...(location === "root" ? {} : { credentials }),
                                    tiers: { spy: { model: "source/spy" } },
                                },
                                permissions: [{ action: "external_directory", resource: "/source/*", effect: "ask" }],
                            }),
                        })

                        const result = await loadAutocodeConfig(worktree, directory, fs)

                        expect(result.credentials).toEqual({ provider: provider ?? "text" })
                        expect(result.tiers.spy).toEqual({ model: "source/spy" })
                        expect(result.externalDirectories).toEqual({ "/source/*": "ask" })
                    }
                }
            }
        })
    })

    test.each(invalidCredentials)("loadAutocodeConfig rejects global %s with a sanitized error despite valid project policy", async (_label: string, credentials: unknown): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const files: Record<string, string> = {
                [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { credentials }, [canary]: canary }),
            }
            for (const [, getPath] of ignoredSources) {
                files[getPath()] = JSON.stringify({ credentials: { provider: "plaintext" }, autocode: { credentials: { provider: "plaintext" } } })
            }

            const error = await loadAutocodeConfig(worktree, directory, makeFs(files)).catch((error: unknown): unknown => error)

            expect(error).toBeInstanceOf(Error)
            expect((error as Error).message).toBe(invalidGlobalPolicyMessage)
            expect((error as Error).message).not.toContain(canary)
            expect((error as Error).message).not.toContain("malformed JSONC")
            expect((error as Error).message).not.toContain(globalAutocodeConfigPath())
        })
    })

    test.each([
        ["global", (): string => globalAutocodeConfigPath()],
        ["project", (): string => localAutocodeConfigPath(directory)],
    ])("loadAutocodeConfig keeps malformed %s JSONC errors distinct from credential policy errors", async (_label: string, getPath: () => string): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            const path = getPath()
            const error = await loadAutocodeConfig(worktree, directory, makeFs({
                [globalAutocodeConfigPath()]: JSON.stringify({ autocode: { credentials: { provider: "auto" } } }),
                [path]: '{"credentials":',
            })).catch((error: unknown): unknown => error)
            const prefix = `autocode: malformed JSONC in ${path}: `

            expect(error).toBeInstanceOf(Error)
            expect((error as Error).message.startsWith(prefix)).toBe(true)
            expect((error as Error).message.length).toBeGreaterThan(prefix.length)
        })
    })

    test("malformed JSONC errors do not expose credential values", async (): Promise<void> => {
        const secret = "malformed-credential-secret"
        const error = await loadAutocodeConfig(worktree, directory, makeFs({
            [globalAutocodeConfigPath()]: `{"autocode":{"credentials":{"text":{"db":{"DATABASE":{"password":"${secret}"}}}}} unexpected`,
        })).catch((reason: unknown): unknown => reason)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).not.toContain(secret)
    })

    test.each([...providers])("loadAutocodeConfig keeps pinned global provider %s and unrelated merges despite malformed credentials elsewhere", async (provider: (typeof providers)[number]): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            for (const [, getPath] of ignoredSources) {
                for (const location of ignoredPolicyLocations) {
                    const credentials = { provider: "native", path: canary, helper: canary }
                    const fs = makeFs({
                        [globalAutocodeConfigPath()]: JSON.stringify({
                            autocode: {
                                credentials: { provider },
                                tiers: { cheap: { variant: "global" }, spy: { model: "global/spy" } },
                            },
                            permissions: [{ action: "external_directory", resource: "/global/*", effect: "deny" }],
                        }),
                        [getPath()]: JSON.stringify({
                            ...(location === "nested" ? {} : { credentials }),
                            autocode: {
                                ...(location === "root" ? {} : { credentials }),
                                tiers: { cheap: { model: "source/cheap" } },
                            },
                            permissions: [{ action: "external_directory", resource: "/source/*", effect: "allow" }],
                        }),
                    })

                    const result = await loadAutocodeConfig(worktree, directory, fs)

                    expect(result.credentials).toEqual({ provider })
                    expect(result.tiers).toEqual({
                        cheap: { model: "source/cheap", variant: "global" },
                        spy: { model: "global/spy" },
                    })
                    expect(result.externalDirectories).toEqual({ "/global/*": "deny", "/source/*": "allow" })
                }
            }
        })
    })

    test.each(autocodeBranches)("loadAutocodeConfig keeps nested credentials alongside %s and preserves unrelated merges", async (_label: string, autocode: Record<string, unknown>, expectedTiers: Partial<Record<ModelTier, TierConfig>>): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            for (const provider of providers) {
                const fs = makeFs({
                    [globalOpencodeConfigPath("jsonc")]: JSON.stringify({
                        autocode: {
                            tiers: {
                                cheap: { model: "opencode/cheap", variant: "opencode" },
                                configured: { spy: { model: "opencode/spy", variant: "opencode" } },
                            },
                        },
                        permissions: [{ action: "external_directory", resource: "/opencode/*", effect: "allow" }],
                    }),
                    [globalAutocodeConfigPath()]: JSON.stringify({
                        autocode: {
                            credentials: { provider },
                            sandbox: { sync_method: "copy", distro: { cache_path: "/global/cache", expire: "never" } },
                            skills: {},
                            ...autocode,
                        },
                        permissions: [{ action: "external_directory", resource: "/global/*", effect: "deny" }],
                    }),
                    [localAutocodeConfigPath(directory)]: JSON.stringify({
                        autocode: {
                            tiers: { cheap: { variant: "project" } },
                            sandbox: { sync_method: "reflink" },
                            skills: {},
                        },
                        permissions: [{ action: "external_directory", resource: "/project/*", effect: "ask" }],
                    }),
                })

                const result = await loadAutocodeConfig(worktree, directory, fs)

                expect(result.credentials).toEqual({ provider })
                expect(result.tiers).toEqual({ cheap: { model: "opencode/cheap", variant: "project" }, ...expectedTiers })
                expect(result.sandbox).toEqual({ sync_method: "reflink", distro_cache_path: "/global/cache", distro_expire: "never" })
                expect(result.externalDirectories).toEqual({ "/opencode/*": "allow", "/global/*": "deny", "/project/*": "ask" })
            }
        })
    })

    test.each([undefined, ...providers])("loadAutocodeConfig supports legacy global credentials with nested provider %s", async (provider: (typeof providers)[number] | undefined): Promise<void> => {
        await withCredentialFixture(async (): Promise<void> => {
            for (const legacyProvider of providers) {
                const result = await loadAutocodeConfig(worktree, directory, makeFs({
                    [globalAutocodeConfigPath()]: JSON.stringify({
                        credentials: { provider: legacyProvider },
                        autocode: provider === undefined ? {} : { credentials: { provider } },
                        [canary]: canary,
                    }),
                    [localAutocodeConfigPath(directory)]: JSON.stringify({ credentials: { provider: "plaintext" }, autocode: { credentials: { provider: "plaintext" } } }),
                }))
                expect(result.credentials).toEqual({ provider: provider ?? legacyProvider })
            }
        })
    })

    test.each(invalidCredentials)("rejects invalid legacy global %s without exposing its contents", async (_label: string, credentials: unknown): Promise<void> => {
        const error = await loadAutocodeConfig(worktree, directory, makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({ credentials, autocode: {} }),
        })).catch((error: unknown): unknown => error)
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe(invalidGlobalPolicyMessage)
        expect((error as Error).message).not.toContain(canary)
    })

    test.each(invalidCredentials)("ignores invalid legacy global %s when nested policy exists", async (_label: string, credentials: unknown): Promise<void> => {
        for (const nested of [{ provider: "windows" }, {}]) {
            const result = await loadAutocodeConfig(worktree, directory, makeFs({
                [globalAutocodeConfigPath()]: JSON.stringify({ credentials, autocode: { credentials: nested } }),
            }))
            expect(result.credentials).toEqual(Object.keys(nested).length ? nested : defaultAutocodeConfig.autocode.credentials)
        }
    })

    test("rejects invalid nested policy despite valid legacy policy without exposing contents", async (): Promise<void> => {
        const error = await loadAutocodeConfig(worktree, directory, makeFs({
            [globalAutocodeConfigPath()]: JSON.stringify({ credentials: { provider: "windows" }, autocode: { credentials: { provider: canary } } }),
        })).catch((error: unknown): unknown => error)
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe(invalidGlobalPolicyMessage)
        expect((error as Error).message).not.toContain(canary)
    })

    test("detailed resolution traces legacy credentials at their actual global path", async (): Promise<void> => {
        await withCredentialFixture(async (project: string): Promise<void> => {
            const path = globalAutocodeConfigPath()
            writeFileSync(path, JSON.stringify({ credentials: { provider: "windows" } }), { mode: 0o600 })
            const details = await loadAutocodeConfigDetails({ worktree: project, directory: project })
            expect(details.config?.credentials).toEqual({ provider: "windows" })
            expect(details.trace).toContainEqual({
                target: ["credentials", "provider"],
                action: "set",
                origin: { file: resolve(path), path: ["credentials", "provider"] },
            })
        })
    })

    test.each([...providers])("loadAutocodeConfig reads exact nested provider %s from an owned real global autocode.jsonc", async (provider: (typeof providers)[number]): Promise<void> => {
        await withCredentialFixture(async (projectDirectory: string): Promise<void> => {
            const contents = `{"autocode":{"credentials":{"provider":"${provider}"}}}`
            const configPath = globalAutocodeConfigPath()
            writeFileSync(configPath, contents, { encoding: "utf-8", mode: 0o600 })

            expect(readFileSync(configPath)).toEqual(Buffer.from(contents, "utf-8"))
            expect(resolveOpenCodePaths().globalAutocodeConfigPath).toBe(configPath)

            const result = await loadAutocodeConfig(projectDirectory, projectDirectory)

            expect(result.credentials).toEqual({ provider })
        })
    })
})

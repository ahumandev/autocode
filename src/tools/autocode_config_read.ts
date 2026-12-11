import { tool } from "@opencode-ai/plugin"
import { readFile } from "node:fs/promises"
import { configRead, formatPath, getParser, parseKeyPath, resolvePath } from "./config/core"
import { configModeFromExtension } from "./config/adapter"
import { createRetryResponse } from "@/utils/tools"
import { expandGlob } from "@/utils/glob"
import { readConfigForDisplay } from "@/credentials/config-display"
import { redactCredentialConfig } from "@/credentials/config-profiles"

export function createAutocodeConfigReadTool() {
  return tool({
    description: "Grep find values in local config/data files (.json/.jsonc/.yaml/.yml/.toml/.ini/.properties/.conf/.env) or read config/data files by glob pattern.",
    args: {
      file_path_glob: tool.schema.string().describe("Glob pattern for config files, e.g. 'configs/**/*.json' or 'package.json'. Prefer exact file path unless unknown, then glob."),
      key_path: tool.schema.string().optional().describe("Optional dotted path with bracket array indexing (e.g. 'server.port', 'ports[0]', 'grid[1][2]') to drill into a specific key. Default = root. Only omit if unknown."),
      key_depth: tool.schema.number().int().min(0).optional().default(100).describe("Maximum traversal depth from key_path. Default = 100. Decrease if previous result contains too much noise."),
      subkey_regex: tool.schema.string().optional().describe("Regex; find nodes with matching key paths. Default = all. Set to search for presence or values of mathcing key regex."),
      value_regex: tool.schema.string().optional().describe("Regex; find leaf nodes with matching values. Default = all. Set to search for presence or keys of matching value regex."),
      max_keys: tool.schema.number().int().min(0).optional().default(40).describe("Cap on total output nodes across all matching files. Default = 40. Only increase for thorough outlines."),
      max_value_chars: tool.schema.number().int().min(0).optional().default(40).describe("Truncate string values exceeding max_value_chars by appending '...'. Default = 40. Choose 7 for outline requests. Increase if needed value was truncated."),
    },
    execute: async (args, context) => {
      const failedAction = "Read configuration file"

      if (typeof args.file_path_glob !== "string" || args.file_path_glob.length === 0) {
        return createRetryResponse(failedAction, new Error("glob required"), "Provide a glob pattern.")
      }

      let subkeyPattern: RegExp | undefined
      let valuePattern: RegExp | undefined
      try {
        subkeyPattern = args.subkey_regex ? new RegExp(args.subkey_regex) : undefined
        valuePattern = args.value_regex ? new RegExp(args.value_regex) : undefined
      } catch (error) {
        return createRetryResponse(failedAction, error, "Fix the regex pattern.")
      }

      if (!context.directory) {
        throw new Error("autocode_config_read: context.directory (project directory) is required but was not provided by host")
      }
      const cwd = context.directory
      const dot = String(args.file_path_glob).replace(/^\.\//, "").startsWith(".agents/jobs")
      const matches = await expandGlob(String(args.file_path_glob), cwd, { dot })
      if (matches.length === 0) {
        return createRetryResponse(failedAction, new Error(`no files matched glob: ${args.file_path_glob}`), "Check the glob pattern and path.")
      }

      const file_paths: Record<string, { key_paths: Record<string, string | null>; nodes_shown: number; nodes_total: number }> = {}

      for (const { key, absolute } of matches) {
        const mode = configModeFromExtension(absolute)
        if (!mode || mode === "markdown") continue

        let raw: string
        try {
          raw = await readConfigForDisplay(absolute, (): Promise<string> => readFile(absolute, "utf8"))
        } catch {
          continue
        }

        const parser = getParser(mode)
        let value: unknown
        try {
          value = redactCredentialConfig(parser.parse(raw))
        } catch {
          continue
        }

        if (args.key_path) {
          const keyPath = parseKeyPath(args.key_path)
          if (keyPath === null) continue
          const resolved = resolvePath(value, keyPath)
          if (!resolved.found) continue
          value = resolved.value
        }

        const result = configRead(value, {
          keyDepth: args.key_depth ?? 100,
          subkeyPattern,
          valuePattern,
          maxKeys: args.max_keys ?? 40,
          maxValueChars: args.max_value_chars ?? 40,
        })

        const key_paths: Record<string, string | null> = {}
        for (const node of result.nodes) {
          key_paths[formatPath(node.path)] = node.value
        }

        file_paths[key] = {
          key_paths,
          nodes_shown: result.nodesShown,
          nodes_total: result.nodesTotal,
        }
      }

      if (Object.keys(file_paths).length === 0) {
        return createRetryResponse(failedAction, new Error(`no readable config files for glob: ${args.file_path_glob}`), "Check the glob pattern and file formats.")
      }

      return JSON.stringify({ file_paths })
    },
  })
}

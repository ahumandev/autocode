import type { Config } from "@opencode-ai/sdk/v2"
import type { PlatformCapabilities } from "../utils/platform"

type CommandMap = NonNullable<Config["command"]>

export function createInstallCommand(capabilities: PlatformCapabilities): CommandMap[string] {
    return capabilities.isWindows ? windowsInstallCommand : linuxInstallCommand
}

const linuxInstallCommand = {
    agent: "execute-os",
    description: "💾 Install or remediate Autocode runtime dependencies.",
    subtask: false,
    template: `
1. Call \`autocode_dependencies\` first.
2. Call \`autocode_autochamber_install\` and present its absolute folder and manual instructions or report its error. Do not claim installation completed.
3. Only treat as no issues when \`next_actions\` is empty, \`required_ok\` is not false, and every optional dependency is ok/skipped/unsupported or has no manual action; then report dependencies OK and stop.
4. Do not stop just because top-level \`ok\` is true. Remediate every dependency as optional when safe; continue after failures and do not let one failure stop the rest.
5. If OpenCode upgrade is needed, use the suggested \`opencode upgrade\` command.
6. If bwrap install is needed, use the reported install command.
7. Handle chrome-devtools MCP (chrome_devtools_mcp), Context7 MCP (context7_mcp), Excel MCP (excel_mcp) availability using reported install_command/guidance; if git_cli is missing, remediate system Git CLI using reported install_command/guidance.
8. Follow dangerous-operation/manual confirmation rules: sudo, password prompts, API keys, manual confirmation, and destructive operations must stop/ask/report, not force.
9. After remediation, rerun \`autocode_dependencies\` and report remaining issues.
10. Summarize succeeded, failed, skipped, unsupported, manual-action, and still missing dependencies.
11. After summary report, perform no next action, just stop.
`
} satisfies CommandMap[string]

const windowsInstallCommand = {
    agent: "execute-os",
    description: "💾 Install or remediate Autocode runtime dependencies.",
    subtask: false,
    template: `
1. Call \`autocode_dependencies\` first.
2. Call \`autocode_autochamber_install\` and present its absolute folder and manual instructions or report its error. Do not claim installation completed.
3. Only treat as no issues when \`next_actions\` is empty, \`required_ok\` is not false, and every optional dependency is ok/skipped/unsupported or has no manual action; then report dependencies OK and stop.
4. Do not stop just because top-level \`ok\` is true. Remediate every dependency as optional when safe; continue after failures and do not let one failure stop the rest.
5. If OpenCode upgrade is needed, use the suggested \`opencode upgrade\` command in CMD.
6. Handle OpenCode (opencode), chrome-devtools MCP (chrome_devtools_mcp), Context7 MCP (context7_mcp), Excel MCP (excel_mcp), Git CLI (git_cli), and browser availability using reported \`install_command\`/guidance. Run commands in CMD and prefer reported \`install_command\`/guidance.
7. Follow dangerous-operation/manual confirmation rules: password prompts, API keys, manual confirmation, and destructive operations must stop/ask/report, not force.
8. After remediation, rerun \`autocode_dependencies\` and report remaining issues.
9. Summarize succeeded, failed, skipped, unsupported, manual-action, and still missing dependencies.
10. After summary report, perform no next action, just stop.
`
} satisfies CommandMap[string]

---
name: author-rules
description: Use `author-rules` to write `AGENTS.md` files.
---

# AGENTS.md Authoring

Use this skill only for `AGENTS.md` files.

## Valid locations

* Project root `AGENTS.md`: common rules applicable to whole repo.
* Subdirectory `AGENTS.md`: specialized rules for that folder and child folders only.
* Use one file per scope when rules apply only there.

## AGENTS.md Layout Template

```markdown
# [TITLE]

[PURPOSE]

[COMMON RULES]

[USER CONTENT]

[CONDITIONAL RULES]
```

Replace placeholders in Root Layout Template as follow:
* Replace [TITLE] with scope of instructions (e.g. Project name for root AGENTS.md or Package purpose for sub AGENTS.md like "Business Services")
* Replace [PURPOSE] with purpose of repo directory (max 20 words)
* Replace [COMMON RULES] with common (applies to most agentic prompts) or critical rules like forbidden actions/limiting scope
  - Group related rules with H2 headers
  - Examples of common rules:
    * Scope of package / directory: e.g. tech used, responsibilities, content included/excluded, etc
    * How repo/package is organized: e.g. dir structure, special files, how to access relevant config/data, etc.
  - Examples of critical rules:
    * Editing style: where/how to edit what, style/tone/formatting, what to avoid/include
    * Common pitfalls
    * Non-obvious, non-standard conventions regarding repo/package
    * Business requirements affecting package architecture
  - When rules contradict: Add conditional rules (move rules to [CONDITIONAL RULES] section)
  - Must be < 30 words per rule
* Only if explicitly requested by user: Add [USER CONTENT] section but instead with H2 title and user-provided content only in Caveman English or bullets
  - Omit entire [USER CONTENT] section by default  
* Replace [CONDITIONAL RULES] rules that apply conditionally:
  - Group related conditions with H2 headers
  - Numbered list to indicate priority of conditions
  - Format "If [some condition], then: [rule]"
  - No conditional rules? Omit entire [CONDITIONAL RULES] section

## Rules

* ALWAYS speak and write Caveman English
* No repetitions
* Only use emojis to highlight important aspects to LLM, like attention, warning, checklists, correct vs wrong
* ALWAYS keep md < 100 lines by:
  1. Cleaning up redundant content (try first)
  2. Removing excessive examples
  3. Summarize trivial info
  4. Merge basic instructions (last resort)
* Use this skill layout/format as example `AGENTS.md`.
* Keep all `AGENTS.md` lean: non-critical, uncommon decisions, discoveries, details, examples, history, preferences belongs in memory, not AGENTS.md

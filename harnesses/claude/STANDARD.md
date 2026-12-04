# Claude Harness Standard (`harnesses/claude/STANDARD.md`)

Harness-specific instruction discovery, prompt-caching rules, subagent frontmatter, and hook contracts for **Claude Code CLI**, **Claude Desktop**, and **Claude Code Projects**.

## 1. `AGENTS.md` vs `CLAUDE.md` Precedence & Projects Shim

Claude Code CLI natively falls back to `AGENTS.md` when no `CLAUDE.md` exists. However, **Claude Code "Projects" workspaces** do not auto-scan `AGENTS.md` and require a `CLAUDE.md` file at the repository root.

### Non-Duplication Verification

- **Precedence rule:** When both `CLAUDE.md` and `AGENTS.md` exist in the same directory, Claude Code CLI prioritizes `CLAUDE.md` and **does not** separately auto-load `AGENTS.md`.
- **1-line `@AGENTS.md` shim:** Placing a 1-line `CLAUDE.md` containing only:
  ```markdown
  @AGENTS.md
  ```
  causes Claude Code CLI, Claude Desktop, and Claude Code Projects to import `AGENTS.md` **exactly once** (zero double-loading), while remaining invisible to Antigravity, Codex, and Gemini CLI.
- **Automated management:** Use `contextuate link-agents --claude-shim` (opt-in) to generate and `--check` this 1-line `CLAUDE.md` deterministically. Repos that do not use Claude Code Projects can omit `CLAUDE.md` completely and rely on native `AGENTS.md` fallback.

## 2. Subagent Frontmatter & Tool Restrictions

- Canonical subagents live in `.agents/agents/<id>.md` and are linked into `.claude/agents/<id>.md` via `contextuate link-agents`.
- **Never declare `tools:`** in `.agents/agents/*.md` (it breaks non-Claude harnesses). Use `disallowedTools: [Edit, Write]` for read-only reviewers and critics.
- Skills live in `.agents/skills/<id>/SKILL.md` and are linked into `.claude/skills/<id>`.

## 3. Prompt Caching (5-Minute & 1-Hour TTL) & Clean Switch

- Claude prompt caches operate on explicit/automatic prefix breakpoints with **5-minute** (default) or **1-hour** extended TTLs.
- Any edit to `AGENTS.md`, `CLAUDE.md`, `.claude/skills/*/SKILL.md` frontmatter, or MCP tool definitions invalidates the prefix cache on the next turn.
- **Clean Switch Rule:** Never switch between Opus, Sonnet, and Haiku mid-thread on a large context. Write a handoff summary to disk and start a fresh session when changing model tiers or crossing `180k–250k` tokens.

## 4. Lifecycle Hooks (`~/.claude/settings.json`)

Claude Code exposes `UserPromptSubmit` hooks in `~/.claude/settings.json` (distinct from Antigravity's `PreInvocation`). See [`hooks/README.md`](hooks/README.md) for the planned `UserPromptSubmit` stale-cache / context-ceiling adapter and configuration contract.

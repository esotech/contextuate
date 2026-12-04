# Contextuate v3 Core Standard (`standard/CORE.md`)

Vendor-neutral, harness-agnostic invariants for AI-assisted software repositories. Every rule here is paired with a deterministic check in `cli/`.

## 1. Sole Root Instruction File: `AGENTS.md`

- `AGENTS.md` at the repository root is the **sole canonical instruction file** for all AI coding assistants.
- Do not maintain parallel copies of instructions in `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, or `docs/ai/.contextuate/` templates.
- **Exception (Claude Code Projects shim):** If a team uses Claude Code "Projects" workspaces that do not auto-scan `AGENTS.md`, generate a 1-line `CLAUDE.md` containing only `@AGENTS.md` via `contextuate link-agents --claude-shim`. See [`harnesses/claude/STANDARD.md`](../harnesses/claude/STANDARD.md) for precedence and non-duplication details.

## 2. Hard Context Budgets

Instruction files and skill metadata are injected into every turn's prompt prefix. Exceeding harness caps causes silent truncation, wasted tokens, and degraded instruction adherence.

| Artifact | Target / Warn | Hard Fail | Enforcement |
|---|---|---|---|
| Compiled global instructions | `>= 20 KB` (warn) | `>= 24 KB` | `contextuate check-budgets --global <file>` |
| Repository `AGENTS.md` (standard) | `<= 6 KB` | `> 6 KB` | `contextuate check-budgets` |
| Repository `AGENTS.md` (multi-platform library) | `<= 18 KB` | `> 18 KB` | `contextuate check-budgets --library` |
| Skill body (`.agents/skills/<id>/SKILL.md`) | `<= 3.5 KB` | `> 3.5 KB` | `contextuate check-budgets` |
| Skill `description` frontmatter | `<= 240 chars` | `> 240 chars` | `contextuate check-budgets` |
| Subagent definition (`.agents/agents/<id>.md`) | `<= 2.5 KB` | `> 2.5 KB` | `contextuate check-budgets` |
| Generated `.cache/codebase_index.md` | `<= 8 KB` | `> 8 KB` | `contextuate index-repo` / `check-budgets` |

Keep `AGENTS.md` slim by linking out to dense machine contracts in `docs/ai/` (loaded on demand) rather than inlining long prose. See [`DOCS-LAYOUT.md`](DOCS-LAYOUT.md).

## 3. Canonical `.agents/` Directory

All repository-scoped skills and subagents live **only** under `.agents/`:

```text
.agents/
├── skills/<skill-id>/
│   ├── SKILL.md            # <= 3.5 KB body, <= 240 char description
│   └── references/         # optional deep-dive docs loaded on demand
└── agents/<agent-id>.md    # <= 2.5 KB (or .agents/agents/<agent-id>/agent.md)
```

### Cross-Harness Frontmatter Rules

1. **`name` must equal the folder/file identifier** (`<skill-id>` or `<agent-id>`).
2. **`description` is required** and must be concise (`<= 240` characters for skills) because harnesses inject all skill descriptions into the system prompt on every turn.
3. **Zero skill-name collisions** across global and repository scopes.
4. **Never declare Claude-specific `tools:` arrays** (e.g., `tools: [Read, Grep, Glob, Bash]`) in canonical `.agents/agents/*.md` frontmatter. Harnesses like Antigravity resolve `tools:` against their own tool registry and fail when given foreign tool names.
   - To mark a subagent read-only, use `disallowedTools: [Edit, Write]` and/or include `read-only` in `description`.
   - Use `contextuate link-agents` to project `.agents/` into harness-specific paths (`.claude/`, `.codex/`, `.gemini/`, `.grok/`) cleanly and idempotently.

## 4. No Silent Workarounds

AI agents frequently bury temporary shims, fallback branches, or hacky comments (`TODO`, `FIXME`, `HACK`, `for now`, `quick fix`) without surfacing them to reviewers.

- **Never ship unflagged workarounds.** If a temporary workaround is genuinely required, surface it in the handoff/PR summary, file a tracking issue, and annotate the code with:
  ```text
  WORKAROUND(org/repo#123): <reason and removal condition>
  ```
- Run `contextuate debt-sweep --diff` before completing a task to flag unlinked workaround comments, long linear `switch` chains (`>= 8` cases), oversized source files (`>= 50 KB`), and duplicate top-level type symbols.

## 5. Regression Fence & Diff Critic

Prevent late-thread regression amnesia on multi-file changes:

1. **Regression Fence (before editing):** State 3–5 concrete existing behaviors or invariants that must remain intact after the change.
2. **Reuse-Before-Creating:** Read `.cache/codebase_index.md` and `docs/ai/` contracts before creating new helpers or abstractions.
3. **Diff Critic (after editing):** Run `contextuate debt-sweep --diff` and review only `git diff` against the Regression Fence before closing out.

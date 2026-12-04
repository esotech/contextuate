# Multi-Root & Hub-and-Spoke Workspaces (`standard/MULTI-ROOT.md`)

Multi-repository engineering estates need clear rules for what belongs in **global user context**, what belongs in a **hub repository**, and what belongs in each **spoke repository**.

## 1. Hub-and-Spoke Placement

| Scope | Path | What Belongs Here | What Does NOT Belong Here |
|---|---|---|---|
| **Global User Context** | Harness global config (e.g., `~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`) | Machine topology, universal safety invariants, global CLI conventions, cross-project boundaries. Keep `< 20 KB` compiled. | Per-repo build commands, domain schemas, long style guides, project-specific workflows. |
| **Hub Repository** | Workspace estate hub (optional) | Repository map, cross-repo architecture decisions, shared baseline skills, workspace tooling. | Secret values, per-repo implementation details. |
| **Spoke Repository** | `<repo>/AGENTS.md` + `<repo>/.agents/` + `<repo>/docs/ai/` | Repo-specific build/test commands, domain contracts, repo-local skills and subagents. Keep `AGENTS.md <= 6 KB`. | Copies of global rules or other repos' instructions. |

## 2. The 2-Pattern `resources[0]` Rule

When an IDE or CLI harness opens a **multi-root workspace** (multiple folders in one session), harnesses differ in how they discover root instruction files and `.agents/` catalogs:

- **Pattern A (Single-Repo Focus):** Open the single target spoke repository as the sole workspace root. All harnesses (`Antigravity`, `Claude Code`, `Codex`, `Gemini CLI`) resolve `<repo>/AGENTS.md` and `<repo>/.agents/` unambiguously.
- **Pattern B (Hub-as-`resources[0]` Multi-Root):** When working across multiple repositories simultaneously, place the **hub (or primary coordinating repo) at index `0`** (`resources[0]` / first workspace folder) and add spoke repos as secondary roots.
  - Harnesses that only scan `resources[0]` for `.agents/skills/` and hooks will reliably find the hub's shared catalog.
  - Keep spoke-specific contracts in each spoke's `AGENTS.md` and `docs/ai/`, and instruct agents in the hub `AGENTS.md` to read `<spoke>/AGENTS.md` before editing files in any secondary root.

## 3. Collision & Duplication Prevention

1. **Unique Skill IDs:** Never reuse the same `<skill-id>` across global scope, hub scope, and spoke scope. Run `contextuate check-budgets --global-skills <dir>` to verify zero collisions.
2. **Never Symlink Spoke Docs Into Global Scope:** Global context is loaded on every turn of every unrelated project. Keep global scope lean so unrelated repositories do not pay a token tax.
3. **Isolated Worktrees:** For parallel branches in the same repository, use `git worktree` and run `contextuate index-repo --install-hook` so each worktree automatically maintains its own `.cache/codebase_index.md`.

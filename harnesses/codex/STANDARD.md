# Codex Harness Standard (`harnesses/codex/STANDARD.md`)

Harness-specific configuration, role generation, sandbox boundaries, and thread discipline for **OpenAI Codex CLI**.

## 1. Instruction & Skill Discovery

- Codex natively reads `AGENTS.md` from the repository root (and parent directories up to the repo boundary) as well as `.agents/skills/<id>/SKILL.md`.
- Do not create duplicate instruction files for Codex. Keep root `AGENTS.md <= 6 KB` (`<= 18 KB` for multi-platform libraries).

## 2. Role & Sandbox Configuration (`.codex/config.toml`)

Codex registers custom multi-agent roles in `.codex/config.toml` pointing to per-role TOML files under `.codex/agents/<id>.toml`.

- **Never hand-edit generated `.codex/agents/*.toml` or `.codex/config.toml`:** Generate and verify them deterministically from `.agents/agents/<id>.md` using `contextuate link-agents`.
- **`sandbox_mode` enforcement:**
  - Read-only agents (`disallowedTools: [Edit, Write]` or `read-only` in `description`) emit `sandbox_mode = "read-only"`.
  - Authoring agents emit `sandbox_mode = "workspace-write"`.
- **Bounded concurrency:** Generated `.codex/config.toml` caps `max_threads = 4` and `max_depth = 1` to prevent recursive agent fan-out.

## 3. No `fork_thread` Sprawl & Prompt-Cache Discipline

- **Avoid `fork_thread` sprawl:** Forking a large conversation multiplies context tokens across branches and makes state drift hard to track. Prefer crisp disk-based handoff summaries and fresh threads with tight scope.
- **Clean Switch Rule:** Do not switch models mid-thread on a large context. When crossing `180k–250k` tokens or moving from design to implementation, write a concise handoff artifact and start a fresh thread.
- **Static prefix:** Never edit `AGENTS.md` or skill frontmatter mid-session unless you immediately start a new session.

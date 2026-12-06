# Antigravity Harness Standard (`harnesses/antigravity/STANDARD.md`)

Harness-specific limits, tool registry contracts, reload tiers, and lifecycle hooks for **Antigravity (2.0+)**.

## 1. Hard Context & Truncation Caps

- **24,000-byte per-file hard cap:** Global and root instruction files (`~/.gemini/GEMINI.md`, repo `AGENTS.md`) silently truncate past 24,000 bytes. Target `< 20 KB` compiled global instructions and `<= 6 KB` per-repo `AGENTS.md`.
- **20,000-token aggregate budget:** Keep combined system rules, skill frontmatter descriptions, and active MCP tool schemas well under 20k tokens so working memory stays focused on code.
- **Native `AGENTS.md` & `.agents/` discovery:** Antigravity reads `AGENTS.md`, `.agents/skills/<id>/SKILL.md`, and `.agents/agents/<id>.md` natively. Do not create `GEMINI.md` or `CLAUDE.md` symlinks for Antigravity.

## 2. Antigravity 2.0 Tool Registry & Subagents

- **Ban Claude-specific `tools:` frontmatter:** Declaring `tools: [Read, Grep, Glob, Bash]` in `.agents/agents/*.md` crashes `invoke_subagent` because Antigravity resolves `tools:` against its own registry.
- **Canonical Antigravity 2.0 tool names:** When generating Antigravity 2.0 `agent.json` manifests via `contextuate link-agents`, use AGY 2.0 tool names (`read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, `send_message`) — legacy 1.x tool names fail in Antigravity 2.0.
- **Read-only subagents:** Declare `disallowedTools: [Edit, Write]` and/or `read-only` in `description` in `.agents/agents/<id>.md`.

## 3. Reload Tiers & Prompt-Cache Safety

- **Tier 0 (Safe mid-session):** Source files, `.cache/codebase_index.md`, `docs/ai/*`, artifacts.
- **Tier 1 (Busts prompt cache):** Editing `AGENTS.md`, global rules, skill `SKILL.md` frontmatter, or enabling/disabling MCP servers mid-session.
- **Tier 2 (New cache prefix):** Switching models mid-thread (never do this on large contexts; follow the Clean Switch Rule in [`standard/PROMPT-CACHING.md`](../../standard/PROMPT-CACHING.md)).

## 4. Shared Config Root & PreInvocation Hook (`session-guard.mjs`)

Antigravity surfaces (IDE, CLI) share `~/.gemini/config/` for global rules, scripts, and lifecycle hooks (`~/.gemini/config/hooks.json`). `PreInvocation` hooks run **before** the model API call:

- **Zero-billing hard stop:** Returning `{"injectSteps": [{"errorMessage": {"userMessage": "..."}}], "terminationBehavior": "terminate"}` halts a stale-cache or over-ceiling turn before any model tokens are billed.
- **Zero-token inline UI banner:** Returning `{"injectSteps": [{"systemMessage": {"systemMessage": "", "metadata": {"user_markdown": "..."}}}]}` renders an inline warning to the human without adding a single token to the model prompt or mutating the KV cache.
- **Install:** `contextuate hooks install --harness antigravity` (verify with `contextuate hooks check --harness antigravity`, remove with `contextuate hooks uninstall --harness antigravity`).

## 5. Detached Remote Control Daemon Restart & Update (`contextuate agy`)

Running `agy remote-control stop` directly inside an active Remote Control turn terminates the daemon hosting the shell before `agy update` or `agy remote-control start` can execute. Use the detached Node.js commands instead:

- `contextuate agy restart` — Detached `stop -> start` (reloads edited `~/.gemini/config/projects/*.json` or MCP configs without updating `agy`).
- `contextuate agy update` — Detached `stop -> agy update -> start`.
- `contextuate agy status` / `contextuate agy logs [N]` — Read-only daemon health, lock state, and restart log inspection.
- **OS isolation:** Uses a transient `systemd-run --user` unit on Linux, a transient `launchctl bootstrap gui/<uid>` LaunchAgent on macOS (escaping `com.google.antigravity-cli-daemon`'s job group), and detached `child_process.spawn` elsewhere.

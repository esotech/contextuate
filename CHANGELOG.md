# Changelog

All notable changes to `@esotech/contextuate` are documented here.

## [3.0.1] - 2026-12-04

### Changed
- **Refreshed `https://contextuate.md/` front page:** Added a clear **What Contextuate Is & How It Works** 3-step architecture section for first-time visitors, moved v2 migration context to a compact note, and explicitly labeled live vs. planned per-harness hooks.
- **Clarified Antigravity shared config root:** Documented `~/.gemini/config/` as the shared configuration folder across Antigravity surfaces.

### Removed
- Removed deprecated standalone `gemini-cli` harness directory (`harnesses/gemini-cli/`) and `gemini-cli` adapter paths from `cli/hooks.mjs`, `cli/link-agents.mjs`, docs, and tests.

## [3.0.0] - 2026-12-04

Clean-slate v3.0.0 rewrite shifting Contextuate from static v2 repo scaffolding to deterministic lifecycle hooks, automated context-budget checks, prompt-cache optimization, and modular per-harness adapters.

> v2.1.2 is preserved on branch `legacy/v2` and tag `v2.1.2`.

### Added
- **Harness-Neutral Standards (`standard/`):** `CORE.md`, `DOCS-LAYOUT.md`, `PROMPT-CACHING.md`, and `MULTI-ROOT.md`.
- **Per-Harness Packs (`harnesses/`):**
  - `antigravity`: `STANDARD.md`, `hooks/hooks.json`, `hooks/session-guard.py` (pre-call stale-cache hard stop, zero-token inline UI nudge, context ceiling with cooldown, 1-shot resend & `!force` overrides, `/compact` & `/btw` bypass, subagent skip, fail-open), and `skills/gemini-orchestrator/`.
  - `claude`: `STANDARD.md` (including Claude Code Projects 1-line `CLAUDE.md` `@AGENTS.md` precedence & non-duplication check), `hooks/README.md`, and `skills/claude-orchestrator/`.
  - `codex`: `STANDARD.md` and `skills/codex-orchestrator/`.
  - `gemini-cli`: `STANDARD.md`.
- **Multi-Harness Authoring Skill (`skills/multi-harness-authoring/`):** Canonical guide + frontmatter compatibility matrix (`<= 3.5 KB` body, `<= 240` char description).
- **Zero-Dependency Node 26 CLI (`cli/`):**
  - `contextuate link-agents` (`.agents/` -> Claude, Codex, Gemini CLI, Grok, optional `--claude-shim` and `--agy-json`, bans `tools:`, Win32 junctions/copies, `--check` drift gate).
  - `contextuate check-budgets` (hard size, description, and skill-collision gates).
  - `contextuate debt-sweep` (`< 1s` scan for unlinked workarounds, `>= 8`-case switches, `>= 50 KB` files, duplicate top-level symbols).
  - `contextuate index-repo` (`< 1s` `.cache/codebase_index.md <= 8 KB` generator + worktree-aware git hooks).
  - `contextuate hooks` (per-harness `install`, `check`, `uninstall`, `status` with `--harness <name>`).
- **Test Suites (`tests/`):** Node unit tests for all CLI commands, Python `unittest` suite for `session-guard.py`, and `tests/public-boundary.test.js` zero-leakage CI gate.
- **Refreshed GitHub Pages site (`docs/`):** Updated `https://contextuate.md/` and `docs/install.sh` for v3.0.0.

### Removed
- Legacy v2 personas (`docs/ai/agents/`, SIBYL, `documentation-expert`), `docs/ai/.contextuate/` templates, root `CLAUDE.md`/`GEMINI.md` symlinks, and the `src/monitor/` daemon (`fastify`, `ioredis`, `node-pty`, `ws`, `node-cron`).

# Changelog

All notable changes to `@esotech/contextuate` are documented here.

## [3.5.1] - 2026-12-25

### Added
- **For Agents site page & machine-readable endpoints (`docs/for-agents.html`, `docs/agents.md`, `docs/llms.txt`, `docs/index.html`, `docs/cli.html`, `docs/styles.css`, `README.md`, PR `#71`):**
  - Added `https://contextuate.md/for-agents.html` with a 3-tab copy-paste agent handoff prompt box (*Install on Machine*, *Adopt in Repo*, *Run Forkestrator*), 4-step setup playbook, Forkestrator (`ctxu8 agy fork`) guide, cross-harness matrix, and verification checklist.
  - Added token-lean plain-Markdown `https://contextuate.md/agents.md` and `https://contextuate.md/llms.txt` endpoints for direct zero-HTML fetching by AI coding assistants.
  - Refreshed `docs/index.html` and `docs/cli.html` with `v3.5.0` Forkestrator Control Center features (`expand`, `watch`, `steer`, `report`, `pause`/`resume`/`abort`, `gate`, Brief & Wait `gated` mode) and `session-guard` settings (`forkGateGuard`, `emptySessionGuard`).

## [3.5.0] - 2026-12-23

### Added
- **Forkestrator dynamic sub-phase expansion (`cli/agy-fork.mjs`, `cli/runtime-config.mjs`, PR `#68`):**
  - Added `ctxu8 agy fork expand [groupId] --add <N> [--subphases <N>] [--reason "..."] [--from-phase <k>] [--force]` for bounded, non-recursive (`depth=1`) sub-phase expansion from static (`depth=0`) phases.
  - Enforced `maxExpansionsPerPhase: 4`, `maxDynamicPhases: 6`, and `maxPhases: 12` caps, stamped `depth=1` / `expandedByPhase`, and added early-completion short-circuit instructions.
- **Phase 0 Control Center watcher, live Origin title status & targeted steering (`cli/agy-fork.mjs`, `cli/conversation-titles.mjs`, `cli/runtime-config.mjs`, `harnesses/antigravity/hooks/session-guard.mjs`, `harnesses/antigravity/skills/gemini-forkestrator/SKILL.md`, PR `#68`):**
  - Added `formatOriginStatusTitle()` (`[P0/N · ▶ P<k>]`, `[P0/N · ⏸ P<k>]`, `[P0/N · ✖ P<k>]`, `[P0/N · ⏹ P<k>]`, `[P0/N · ⏹ aborted]`, `[P0/N · ✓]`) composing idempotently with `--stamp` and auto-updating Phase 0's title across `next`, `expand`, `report`, `pause`, `resume`, `abort`, `gate`, `close`, and `watch`.
  - Added `ctxu8 agy fork watch [groupId] [--since <cursor>] [--interval <sec>] [--timeout <dur>] [--live] [--once]` to poll `manifest.json` + optional live `GetConversation` `runState` at 0 LLM tokens, waking Origin only on real transitions, gated Brief & Wait pauses, or live `RUN_STATE_IDLE` stalls with clickable Phase Index tables (`[Phase k](conversation://<id>)`) and compact summaries (`maxSummaryChars: 400`).
  - Added `fork report`, `fork pause [--hard]`, `fork resume`, `fork abort`, `fork gate <auto|gated>`, and phase-targeted `fork steer --phase <N|next|all> --note "..."` (delivered once via `session-guard` `PreInvocation` `injectSteps` and expired on phase completion; `pause --hard` and `abort` enforced via `PreToolUse` on execution phases).
  - Added structured `forkestrator` config defaults in `~/.contextuate/config.json` (`watchMode: "off"`, `watchIntervalSeconds: 15`, `watchTimeoutMinutes: 60`, `originTitleStatus: true`, `maxSummaryChars: 400`).

## [3.4.1] - 2026-12-22

### Fixed
- **Forkestrator `gated` mode → Brief & Wait (`cli/agy-fork.mjs`, `harnesses/antigravity/hooks/session-guard.mjs`, PR `#65`):**
  - Replaced idle blank conversation creation (and unconsumed `*-pending-prompt.md` files) with a read-only Turn-1 **Brief & Wait** kickoff prompt so `gated` phase conversations immediately display the phase plan, preconditions, and approval request in chat.
  - Fixed `syncForkestratorPhaseRunning` to check `hasPlannerResponse` (`Boolean(last)`) instead of `!hasTranscriptFile`, eliminating stuck `"status": "gated"` manifests when Antigravity writes step-0 `USER_INPUT` before firing `PreInvocation`.
  - Persisted `manifest.json` and the session ledger immediately after `CreateConversation` (before `UpdateConversation`), included `'gated'` phases in `fork close`, and added automatic Turn-1 recovery for legacy `*-pending-prompt.md` files via `injectSteps`.
- **Blank conversation prevention & Brief-and-Wait gate guards (`cli/agy-conversation.mjs`, `harnesses/antigravity/hooks/session-guard.mjs`, `cli/runtime-config.mjs`, PR `#65`):**
  - Required `--prompt` or `--prompt-file` on `ctxu8 agy conversation create` unless `--allow-empty` is explicitly passed.
  - Added `hooks.sessionGuard.settings.forkGateGuard` (default `true`, enforcing read-only Turn-1 execution on `gated` Forkestrator phases until the user replies on Turn 2+) and `hooks.sessionGuard.settings.emptySessionGuard` (default `true`, blocking blank `agy conversation create` and inline `CreateConversation` commands without a prompt).

## [3.4.0] - 2026-12-22

### Added
- **Conversation title date-stamping & rollover title carry-over (`cli/conversation-titles.mjs`, `cli/agy-conversation.mjs`, `harnesses/antigravity/hooks/session-guard.mjs`, `cli/agy-fork.mjs`, PR `#62`, closes `#35`):**
  - Added standalone `ctxu8 agy conversation stamp <query|uuid>` (`--mode range|last|created`, `--archive` preserving pinned threads unless `--force`, `--to <id>` / `--to-current` carrying the clean `<Base Title>` onto the rollover thread with `--keep-existing` opt-in).
  - Added `ctxu8 agy conversation copy --stamp-source [range|last|created]` and `--archive-source` (gives successors the clean stripped `<Base Title>`, stamps source only after creation succeeds, and degrades non-fatally on update failure).
  - Added structured `~/.contextuate/config.json` settings (`hooks.sessionGuard.settings.forkStampSourceDate`, `forkArchiveSource`, and `forkestrator.stampTitlesOnClose`) and Turn-1 `!fork` housekeeping instruction in `session-guard.mjs`.
  - Added `ctxu8 agy fork close --stamp [mode]` sharing one title-prefix formatter (`cli/conversation-titles.mjs`) with Forkestrator's `[PX/N]` phase prefixes.
- **Fast local UUID-prefix lookup & `ListConversations` resilience (`cli/agy-conversation.mjs`, PR `#62`):** Added a `< 5ms` local UUID-prefix fast-path scanning Antigravity `brain/` directories and `.session-guard-state.json` before calling `GetConversation` directly, plus automatic `pageSize: 20` retry on `ListConversations` timeout and a 30s default RPC timeout.

## [3.3.3] - 2026-12-22

### Security
- **Node.js engine floor (`package.json`, PR `#53`):** Raised minimum `engines.node` from `>=26.0.0` to `>=26.15.1` to exclude Node.js 26.0.0–26.15.0 runtimes affected by CVE-2026-143945.
- **Strict config file permissions (`cli/runtime-config.mjs`, PR `#58`):** Enforced `0700` directory and `0600` file permissions in `writeConfigAtomic()` for `~/.contextuate/config.json` on POSIX platforms.

### Fixed
- **Forkestrator dry-run safety, final `commitSha` on close, and `forkestrator.enabled` enforcement (`cli/agy-fork.mjs`, `harnesses/antigravity/hooks/session-guard.mjs`, PR `#52`, closes `#51`):** Validated inputs/project/model and short-circuited `--dry-run` before Barrier Step 1 disk mutations, updated `fork close` to record the final phase ending `commitSha` (and honor `--commit`), enforced `forkestrator.enabled` (with `--force` escape hatch), derived `forkestrator/` from `configPath` when omitted, and rejected `.` / `..` group ID traversal.

### Changed
- **Unified runtime config for session-guard (`harnesses/antigravity/hooks/session-guard.mjs`, PR `#58`):** Removed legacy `SESSION_GUARD_*` environment-variable fallbacks in favor of `~/.contextuate/config.json` (`CONTEXTUATE_CONFIG_PATH` override preserved).
- **Documentation site & CLI reference (`docs/cli.html`, `docs/index.html`, `docs/styles.css`, `README.md`, PR `#59`, closes `#13`):** Added dedicated `docs/cli.html` covering all 7 commands (`index-repo`, `link-agents`, `debt-sweep`, `check-budgets`, `hooks`, `config`, `agy`) and bundled Antigravity skills, refreshed `#capabilities` on `contextuate.md`, and updated archived v2.1.2 links from the removed `legacy/v2` branch to git tag `v2.1.2`.
- **Release CI verification (`.github/workflows/guard-main.yml`, PR `#58`):** Added a 3-OS matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) with a stripped-`PATH` hook smoke test on `main` release PRs.

## [3.3.2] - 2026-12-21

### Changed
- **Forkestrator phase-prefixed thread titles (`cli/agy-fork.mjs`, PR `#55`):** Prefixed Forkestrator conversation titles with `[P0/N]` / `[Pk/N]` via `formatPhaseTitle()` so phase numbers stay visible in narrow Antigravity sidebars instead of getting truncated as trailing suffixes, stamped `annotations.title` on Phase 0 during `ctxu8 agy fork init`, and prevented double-prefixing when an explicit `--title` already carries a phase prefix.

## [3.3.1] - 2026-12-18

### Added
- **Bundled Antigravity skill sync (`ctxu8 hooks install|check|status|uninstall --harness antigravity`):** `cli/hooks.mjs` now copies all 4 bundled skills (`ctxu8-agy-conversations`, `ctxu8-agy-daemon`, `gemini-forkestrator`, `gemini-orchestrator`) into `~/.gemini/config/skills/<id>/` with a `.contextuate-managed.json` ownership marker, cleanly replaces dangling or Contextuate-managed symlinks, protects unmanaged user-owned skills, detects missing or drifted skill files during `check`/`status`, and removes only Contextuate-managed skills on `uninstall`.

### Fixed
- **Post-upgrade hook & skill re-sync (`cli/update-check.mjs` & `package.json` `postinstall`):** Successful interactive upgrades in `maybeCheckForUpdate` and global non-git `npm install -g` upgrades now automatically re-sync `session-guard.mjs` and all bundled Antigravity skills whenever Antigravity hooks are already installed.

## [3.3.0] - 2026-12-18

### Added
- **Gemini Forkestrator (`ctxu8 agy fork` & `gemini-forkestrator` skill, PR `#48`):** Added deterministic multi-phase session chaining for Antigravity (`init`, `next`, `status`, `list`, `search`, `close`, `prune`), storing group manifests, static `spec.md`, living `handoff.md`, and per-phase session snapshots under `~/.contextuate/forkestrator/<groupId>/` with `auto` and `gated` modes, `--group` conversation tagging, `session-guard.mjs` phase-running sync, and structured `forkestrator` defaults in `~/.contextuate/config.json`.
- **Gemini Helium model & thinking-level support (PR `#49`):** Added full support for `gemini-helium-{low,medium,high,xhigh}` across `gemini-orchestrator/SKILL.md`, `session-guard.mjs`, `cli/agy-conversation.mjs`, and `harnesses/antigravity/STANDARD.md`, including family-default thinking selection when `--thinking` is omitted (`helium` -> `high`; `neon`/`carbon`/`hydrogen` -> `medium`), `gemini-4-helium*` alias normalization, and native Orchestrator (`Neon` planner + `Helium` executor) guidance.

### Fixed
- **Model guard & resolution edge cases (PR `#48`, PR `#49`):** Fixed `HIGH_BURN_MODEL_RE` in `session-guard.mjs` so `gemini-helium-xhigh` is not falsely flagged as high-burn, closed a `PreToolUse` blind spot for raw `gemini-pro-orchestrator` (Carbon), prevented `ctxu8 agy fork next` from downgrading explicit/suffixed/orchestrator models via `forkCfg.defaultThinking`, made bare `--model orchestrator` prefer `gemini-pro-orchestrator-neon` over Carbon, fixed offline `--thinking` suffix swapping, and prevented `resolveDefaultModel()` from falling back to Carbon.

## [3.2.6] - 2026-12-16

### Added
- **Antigravity project discovery & name/folder resolution (PR `#46`):** Added `ctxu8 agy conversation projects [query] [--include-sidecar] [--json]` reading `~/.gemini/config/projects/*.json` (with fallback to `<appDataDir>/cache/projects.json`, excluding internal sidecars by default and marking `$ANTIGRAVITY_PROJECT_ID` with `*`), plus `resolveProjectSpec()` so `--project` and `--to-project` across `list`, `find`, `create`, and `copy` resolve project names, folder names/paths, or UUIDs with clear ambiguity and not-found errors.

### Changed
- **Antigravity conversation skill discovery & precedence (PR `#46`):** Rewrote `harnesses/antigravity/skills/ctxu8-agy-conversations/SKILL.md` description and precedence rules to match natural-language session/thread/chat triggers and explicitly supersede the built-in `conversations` curl skill within the 240-char description and 3.5 KB body budgets.

## [3.2.5] - 2026-12-14

### Added
- **Deterministic zero-lookup CLI shims (`~/.contextuate/bin/`, PR `#44`):** Added `ensureCliShims()` in `cli/runtime-config.mjs` (invoked by `ensureUserConfig()`, CLI startup, and `postinstall`) to maintain self-healing launchers pinned to the active `node` binary and `cli/contextuate.mjs`—atomic `0755` POSIX shims (`ctxu8`, `contextuate`) in `0755` `binDir` on Linux/macOS, and dual `.cmd` (`setlocal` + `exit /b %ERRORLEVEL%`) plus extensionless POSIX shims on Windows. Recorded `runtime.cliPath` and `runtime.binDir` in `~/.contextuate/config.json`.

### Changed
- **Zero-lookup Antigravity skill invocations (PR `#44`):** Updated `ctxu8-agy-conversations` and `ctxu8-agy-daemon` skills to invoke `~/.contextuate/bin/ctxu8` directly across non-login agent shells without `which`, `find`, or login-shell probes.

### Fixed
- **Non-login `agy` binary resolution in `conversation models` (PR `#44`):** Updated `listAvailableModels()` in `cli/agy-conversation.mjs` to resolve the `agy` binary via `resolveAgyBin()` instead of relying on bare `agy` being on `$PATH`.

## [3.2.4] - 2026-12-14

### Changed
- **Retryable & verbose npm OIDC Trusted Publishing (`#41`, PR `#42`):** Added `workflow_dispatch` to `.github/workflows/release.yml`, decoupled `npm_published` checks from `tag_exists`, verified and reused the immutable GitHub Release `SHA256SUMS.txt` tarball on npm-only retries, added `--loglevel verbose` to surface registry OIDC exchange diagnostics, and normalized `package.json` `bin` paths.

### Fixed
- **Clean `session-guard` nudge state & `--home` config scoping (`#41`, PR `#42`):** Stopped setting `blocked_reason` on non-blocking `staleCacheMode` / `contextCeilingMode` nudges so subsequent manual `!fork` handoffs report `Manual handoff via !fork`, and scoped `ensureUserConfig()` in `cli/hooks.mjs` to `--home` during custom-home installs and tests.

## [3.2.3] - 2026-12-14

### Fixed
- **npm OIDC Trusted Publishing `setup-node` auth placeholder (`.github/workflows/release.yml`):** Removed `registry-url: "https://registry.npmjs.org"` from `actions/setup-node@v4` (which injected `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` with dummy `NODE_AUTH_TOKEN: XXXXX-XXXXX-XXXXX-XXXXX`, suppressing npm 11's OIDC token exchange with `E404`), explicitly unset `NODE_AUTH_TOKEN`/`NPM_TOKEN`, and published the exact packed tarball matching `SHA256SUMS.txt`.

## [3.2.2] - 2026-12-14

### Added
- **Conversation links & bidirectional session provenance (PR `#27`):** `ctxu8 agy conversation` (`create`, `copy`, `get`, `find`) now emits clickable `conversation://` Markdown links, resolved model and project metadata, and source/target session provenance.
- **Automated npm OIDC Trusted Publishing (PR `#32`, `#33`):** Enabled `npm publish --provenance --access public` via GitHub Actions OIDC (`id-token: write`, zero long-lived npm tokens) in `.github/workflows/release.yml`.

### Changed
- **Non-blocking `session-guard` stale-cache & ceiling defaults (PR `#38`):** Added `hooks.sessionGuard.settings.staleCacheMode` and `contextCeilingMode` (`"nudge"` | `"block"`, defaulting to zero-token inline UI nudges while keeping `modelGuard`, `fanoutGuard`, and `tamperGuard` as hard-stops).
- **Zero-subprocess reverse `!fork <id>` handoff (PR `#34`, `#38`):** Replaced subprocess spawning in `!fork` with pure `PreInvocation` `systemMessage` injection (`!fork <shortId>` placed cleanly at the end of guard messages, queued `!fork <id>` support on `invocationNum > 1`, and blocked attachment metadata preservation).

### Fixed
- **Persistent `gemini-orchestrator` thread state & transcript backfill (PR `#38`):** `session-guard.mjs` now persists `orchestrator_active` per `conversationId` as soon as `gemini-orchestrator` is invoked (including backticked, quoted, and `<SKILL>` forms), lazily backfills orchestrator state from prior `USER_INPUT` lines in existing transcripts without false positives on tool output/paths/negations, and carries orchestrator state across `!fork <id>` so follow-up discussion turns and Neon → Carbon switches never re-trigger missing-orchestrator stops.
- **Zero-threshold sentinel on stale-cache guards (PR `#38`):** Setting any stale-cache numeric threshold to `0` now cleanly disables that tier instead of triggering every turn.
- **Windows `cmd.exe`-safe Antigravity hook paths & `execPath` parity (PR `#28`, `#37`):** Probed minimal non-interactive system `PATH`, verified `realpath` parity against `process.execPath`, and emitted `cmd.exe`-safe quoted paths (`call "<node>" "<script>"`) on Windows instead of unexpanded `~/`.

## [3.2.0] - 2026-12-06

### Added
- **Short CLI alias `ctxu8` & Antigravity conversation CLI (PR `#24`):** Added `ctxu8` bin alias alongside `contextuate`, zero-dep Node 26 ESM `contextuate agy conversation` (`models`, `list`, `find`, `get`, `create`, `update`, `archive`, `unarchive`, two-step `0600` confirmation-nonce `delete`, and surface-safe handoff `copy` via `$ANTIGRAVITY_LS_ADDRESS` `ConversationService`), Antigravity skills (`ctxu8-agy-conversations`, `ctxu8-agy-daemon`), and Session Launch Spec across orchestrator skills.
- **Detached Antigravity Remote Control CLI (PR `#23`):** Added `contextuate agy restart`, `update`, `status`, and `logs` with detached launchers (`systemd-run --user` on Linux, transient `launchd` LaunchAgent on macOS, detached Node fallback), single-instance lock, and log rotation.

### Changed
- **Configurable public-boundary denylist (PR `#25`):** Removed hardcoded proprietary/fleet literals from `tests/public-boundary.test.js`, retaining generic leak rules in the public suite and adding optional `CONTEXTUATE_BOUNDARY_DENYLIST` env/secret support in CI and Release workflows.
- **Explicit non-implemented status for `hooks` (PR `#25`):** `hooks install` and `uninstall` now report `not yet implemented` (non-zero) when targeting `claude`/`codex` explicitly or when zero installable harnesses are detected, while keeping `status`/`check` and mixed Antigravity installs clear.

### Fixed
- **Preserve custom `.codex/config.toml` tables (PR `#25`):** `link-agents` now merges into a managed `# BEGIN/END contextuate link-agents` section instead of overwriting existing `[mcp_servers.*]` or custom `[features]`/`[agents]` tables.
- **Stepped `session-guard.mjs` tail read (PR `#25`):** Expanded `readLastPlannerStep()` from a fixed 64 KB EOF slice to stepped backward reads (`64 KB -> 256 KB -> 1 MB`) so oversized trailing transcript entries do not bypass the guard.
- **Conversation CLI loopback & copy parity (PR `#25`):** Added Win32 `localhost` → `127.0.0.1` loopback normalization, default `AbortSignal.timeout(15000)`, and default model fallback in `handleCopy()` matching `handleCreate()` and `ctxu8-agy-conversations/SKILL.md`.

## [3.1.0] - 2026-12-05

### Added
- **Once-per-version CLI update checker (`#19`, PR `#20`):** Added `cli/update-check.mjs` wired into `cli/contextuate.mjs` (`--no-update-check` opt-out, `./cli/update-check` export). Checks GitHub Releases latest (with npm registry fallback) once per `24h`, prompts `[y/N]` at most once per unseen version on interactive TTY (`npm install -g @esotech/contextuate@<ver>` with release `.tgz` fallback), prints a `git pull` notice in local clones, and fails open offline.
- **Multi-language `index-repo` extraction & progressive `<= 8 KB` compaction (`#15`, PR `#18`):** Added `.php` and `.jsx` support across `cli/index-repo.mjs` and `cli/debt-sweep.mjs`; expanded language-aware extractors (JS/TS `export const`/arrow helpers & types, PHP classes/traits/functions, Go `func`/`type`, Rust `pub fn`/`struct`/`enum`/`trait`, Python `def`/`class`, Swift, Shell); included untracked non-ignored files (`git ls-files --cached --others --exclude-standard`); added duplicate function/type `<file:line>` radar; and replaced raw tail slicing with progressive section-cap compaction.
- **Win32 orphan pruning & lexical `debt-sweep` test coverage (`#14`, PR `#17`):** Expanded `tests/cli.test.js` for strict self-scan, Allman `switch`, untracked `--diff`, minimal-`PATH` `post-checkout` hook execution, and Win32 copy-mode orphan cleanup.

### Changed
- **Zero-dependency Node.js 26 LTS ESM `session-guard` & hook schema (PR `#12`, `#10`/`#11`):** Ported `session-guard.mjs` to pure Node 26 ESM (eliminating Python from runtime, CI, and tests), aligned `cli/hooks.mjs` with the `"session-guard"` hook-group schema and quoted `process.execPath` fallback, and migrated legacy `session-guard.py` entries cleanly.

### Fixed
- **`debt-sweep --strict` false positives, Allman `switch`, & `--diff` untracked files (`#14`, PR `#17`):** Scanned only extracted comment spans (skipping code strings, template literals, and regex literals), tightened `\bshim\s+for\b` phrasing, handled next-line `switch (...) {`, and included untracked working-tree files under `--diff`.
- **Non-login shell `index-repo` git hook fallback (`#14`, PR `#17`):** Added pinned `process.execPath` fallback in `post-checkout` / `post-merge` when `contextuate` is absent from minimal non-login `PATH`s.
- **Win32 copy-mode agent pruning (`#14`, PR `#17`):** Marked Win32 copied agent files with `GEN_TAG` and pruned orphaned copies while preserving unmanaged manual agent files.

## [3.0.1] - 2026-12-04

### Changed
- **Refreshed `https://contextuate.md/` front page:** Added a clear **What Contextuate Is & How It Works** 3-step architecture section for first-time visitors, moved v2 migration context to a compact note, and explicitly labeled live vs. planned per-harness hooks.
- **Clarified Antigravity shared config root:** Documented `~/.gemini/config/` as the shared configuration folder across Antigravity surfaces.

### Removed
- Removed deprecated standalone `gemini-cli` harness directory (`harnesses/gemini-cli/`) and `gemini-cli` adapter paths from `cli/hooks.mjs`, `cli/link-agents.mjs`, docs, and tests.

## [3.0.0] - 2026-12-04

Clean-slate v3.0.0 rewrite shifting Contextuate from static v2 repo scaffolding to deterministic lifecycle hooks, automated context-budget checks, prompt-cache optimization, and modular per-harness adapters.

> v2.1.2 is preserved on git tag [`v2.1.2`](https://github.com/esotech/contextuate/tree/v2.1.2).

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

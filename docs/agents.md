# Contextuate v3 — Agent Installation & Operating Guide

> Canonical machine-readable guide for AI coding assistants (Antigravity, Claude Code, Codex CLI).
> Package: `@esotech/contextuate` (MIT, zero runtime deps, Node.js >= 26.15.1 ESM)
> CLI binaries: `contextuate` and short alias `ctxu8` (plus zero-lookup shims at `~/.contextuate/bin/ctxu8`)
> Human docs: https://contextuate.md/for-agents.html | CLI ref: https://contextuate.md/cli.html

## 1. Install on This Machine

Run these checks in order before configuring a repository:

```bash
# 1. Verify Node.js >= 26.15.1 (required; Python is NOT used)
node -v

# 2. Install globally from npm (registers `contextuate`, `ctxu8`, and `~/.contextuate/bin/` shims)
npm install -g @esotech/contextuate
# Alternative installer: curl -fsSL https://contextuate.md/install.sh | bash

# 3. Verify CLI and inspect detected harnesses
~/.contextuate/bin/ctxu8 --version --no-update-check
~/.contextuate/bin/ctxu8 hooks status --no-update-check
```

### Install Per-Harness Hooks & Bundled Skills

- **Antigravity (live):** installs pure-Node `session-guard.mjs` into `~/.gemini/config/hooks.json` and syncs all 4 bundled skills (`gemini-orchestrator`, `gemini-forkestrator`, `ctxu8-agy-conversations`, `ctxu8-agy-daemon`) into `~/.gemini/config/skills/` without touching user-owned skills:
  ```bash
  ctxu8 hooks install --harness antigravity
  ctxu8 hooks check --harness antigravity
  ctxu8 config show
  ```
- **Claude Code / Codex CLI:** runtime hook adapters are planned; use `ctxu8 link-agents --harness claude` (add `--claude-shim` for Claude Code Projects) or `ctxu8 link-agents --harness codex` in repositories.

If a user wants to customize `session-guard` or `forkestrator` defaults, edit `~/.contextuate/config.json` via CLI (never hard-code env vars):

```bash
ctxu8 config get hooks.sessionGuard.settings.staleCacheMode
ctxu8 config set hooks.sessionGuard.settings.staleCacheMode block   # or "nudge" (default)
ctxu8 config set hooks.sessionGuard.settings.contextCeilingMode block
ctxu8 config set forkestrator.defaultGateMode auto                 # or "gated" (Brief & Wait)
```

## 2. Adopt Contextuate in a Repository

Follow this layout so instructions never silently truncate and skills/subagents never drift across harnesses:

```text
repo/
├── AGENTS.md                        # Sole canonical root router (<= 6 KB; <= 18 KB with --library)
├── .agents/
│   ├── skills/<skill-id>/SKILL.md   # Body <= 3.5 KB; YAML description <= 240 chars
│   └── agents/<agent-id>.md         # <= 2.5 KB; NEVER use Claude-only `tools:` array
├── docs/                            # Human narratives, ADRs, runbooks
├── docs/ai/                         # Dense machine contracts loaded on demand
├── .ignore                          # Contains `!.cache/` so search tools read the index
└── .cache/codebase_index.md         # Auto-generated <= 8 KB map (gitignored)
```

### Step-by-Step Repo Setup

1. **Keep `AGENTS.md` slim:** Move deep architecture prose to `docs/ai/` and link to it from `AGENTS.md`. Omit duplicate `GEMINI.md` / `CLAUDE.md` copies (for Claude Code Projects only, generate a 1-line `@AGENTS.md` bridge via `--claude-shim`).
2. **Author `.agents/` neutrally:** Ensure YAML `name` matches the folder/file ID. For read-only subagents, use `disallowedTools: [Edit, Write]` — **never** declare `tools: [Read, Grep, Bash]`, which breaks Antigravity's tool registry.
3. **Run deterministic setup & gates:**
   ```bash
   ctxu8 index-repo --ensure-ignore --install-hook
   ctxu8 link-agents                  # add --claude-shim and/or --agy-json if needed
   ctxu8 link-agents --check          # read-only CI drift gate
   ctxu8 check-budgets                # add --library for multi-platform libraries
   ctxu8 debt-sweep --diff            # < 1s scan for unlinked workarounds & code debt
   ```
4. **Wire CI gates:** Add `npx @esotech/contextuate check-budgets`, `link-agents --check`, and `debt-sweep --diff origin/main --strict` to CI. Tag any approved temporary workaround in code as `WORKAROUND(org/repo#N): <reason>`.

## 3. Hard Context Budgets

| Artifact | Warn | Hard Fail |
|---|---|---|
| Compiled global instructions (`--global <file>`) | >= 20 KB | >= 24,000 B |
| Repo `AGENTS.md` (standard / `--library`) | — | > 6 KB / > 18 KB |
| Skill `SKILL.md` body / `description` | — | > 3.5 KB / > 240 chars |
| Subagent `.agents/agents/*.md` | — | > 2.5 KB |
| Generated `.cache/codebase_index.md` | — | > 8 KB |

## 4. Operating Antigravity (`ctxu8 agy`)

Always invoke `~/.contextuate/bin/ctxu8` in non-login agent shells so commands succeed with zero `PATH` probing.

### Pre-Call Session Guard (`session-guard.mjs`)
- Runs in `< 15 ms` before model calls to prevent stale KV-cache re-billing (`idle >= 60m @ >= 150k` or `idle >= 120m @ >= 80k`), context ceilings (`180k` nudge / `250k` stop), wrong high-burn models, blank conversations, and unauthorized edits on `gated` Turn-1 phases.
- Overrides: resend once, prefix `!force` (`+100k` cooldown), use `/compact` or `/btw` (bypassed), or type `!fork <shortId>` in a new thread for a zero-subprocess handoff.

### Surface-Safe Conversations & Detached Daemon
```bash
ctxu8 agy status                                # Daemon, PIDs, lock, log tail
ctxu8 agy restart                               # Detached stop + start (survives agent self-stop)
ctxu8 agy conversation models                   # Live models & thinking levels
ctxu8 agy conversation projects                 # Discover projects (* = current)
ctxu8 agy conversation find "<query>" --json    # Search conversations
ctxu8 agy conversation create --title "<Title>" --model neon --thinking medium --prompt "<Prompt>"
ctxu8 agy conversation copy <id> --stamp-source --archive-source
```

### Forkestrator (`ctxu8 agy fork`) — Multi-Phase Session Chaining
Use Forkestrator when a rollout spans multiple milestones or risks bloating context past `150k–180k` tokens. Instead of lossy compaction in one marathon thread, each phase runs in a **fresh Antigravity conversation** sharing one external directory at `~/.contextuate/forkestrator/<groupId>/` (`manifest.json`, `artifacts/spec.md`, `artifacts/handoff.md`, and per-phase `sessions/` snapshots).

```bash
# Phase 0 (Origin): plan, write artifacts/spec.md + artifacts/handoff.md, spawn Phase 1
ctxu8 agy fork init --title "<Epic>" --phases 3 --gate auto --worktree <path> --verify "<cmd>"
ctxu8 agy fork next <groupId> --subtitle "<Phase 1>"

# Optional 0-token Control Center watch (wakes Origin only on transitions/stalls)
ctxu8 agy fork watch <groupId> --live --since 0

# Mid-flight controls from Origin
ctxu8 agy fork steer <groupId> --phase next --note "<directive>"
ctxu8 agy fork expand <groupId> --add 2 --reason "<why>"   # bounded non-recursive depth=1
ctxu8 agy fork pause <groupId> --hard                      # or resume / abort / gate gated

# Phase k: update artifacts/handoff.md first, then advance atomically (or report blocked)
ctxu8 agy fork next <groupId> --subtitle "<Next>" --summary "<1-line>" --discoveries "<guardrails>"
ctxu8 agy fork report <groupId> --status blocked --summary "<1-line>"

# Final phase: update artifacts/handoff.md, then close (optional --stamp --archive)
ctxu8 agy fork close <groupId> --summary "<outcome>" --stamp --archive
```

- `auto` mode runs phases continuously; `gated` mode runs a read-only Turn-1 **Brief & Wait** so the human approves before edits begin on Turn 2+.
- Phase 0's title auto-updates live (`[P0/N · ▶ P<k>]`, `⏸`, `✖`, `✓`).

## 5. Verification Checklist

Before reporting installation or adoption complete, confirm all applicable checks pass:

```bash
ctxu8 --version --no-update-check
ctxu8 hooks check --harness antigravity --no-update-check   # when Antigravity is present
ctxu8 check-budgets
ctxu8 link-agents --check                                   # when .agents/ exists
ctxu8 debt-sweep --diff
```

## 6. Reference Links

- Site Index: https://contextuate.md/llms.txt
- For Agents (HTML + copyable prompts): https://contextuate.md/for-agents.html
- CLI Reference: https://contextuate.md/cli.html
- Core Standard: https://raw.githubusercontent.com/esotech/contextuate/main/standard/CORE.md
- Prompt Caching Standard: https://raw.githubusercontent.com/esotech/contextuate/main/standard/PROMPT-CACHING.md
- Antigravity Standard: https://raw.githubusercontent.com/esotech/contextuate/main/harnesses/antigravity/STANDARD.md
- Claude Standard: https://raw.githubusercontent.com/esotech/contextuate/main/harnesses/claude/STANDARD.md
- Codex Standard: https://raw.githubusercontent.com/esotech/contextuate/main/harnesses/codex/STANDARD.md

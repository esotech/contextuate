# Contextuate v3

**Deterministic lifecycle hooks, context budget checks, prompt-cache optimization, and modular per-harness adapters for AI coding assistants.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 26.15.1](https://img.shields.io/badge/Node.js-%3E%3D26.15.1-brightgreen.svg)](package.json)
[![Website](https://img.shields.io/badge/docs-contextuate.md-1477c2.svg)](https://contextuate.md)
[![For Agents](https://img.shields.io/badge/for--agents-agents.md-10b981.svg)](https://contextuate.md/for-agents.html)

Contextuate v3 shifts from static v2 repo scaffolding (`docs/ai/.contextuate/`, generic personas, and heavy monitor daemons) to **deterministic runtime guards, `< 1s` CLI checks, and modular per-harness packs** with zero runtime npm dependencies.

> **Handing setup to an AI coding assistant?** Point your agent at [`https://contextuate.md/agents.md`](https://contextuate.md/agents.md) (or grab copy-paste handoff prompts on [`https://contextuate.md/for-agents.html`](https://contextuate.md/for-agents.html) and the [`llms.txt`](https://contextuate.md/llms.txt) index).
>
> **Looking for v2 (`@esotech/contextuate@2.1.2`)?** Archived on git tag [`v2.1.2`](https://github.com/esotech/contextuate/tree/v2.1.2).

---

## Why v3? (Empirical Findings)

Measurements across 18,000+ multi-harness agent turns (Antigravity 2.0, Claude Code, Codex) show four failure modes that static templates cannot solve:

1. **Silent truncation & context bloat:** Root and global instruction files silently truncate past harness caps (e.g., Antigravity's `24,000`-byte per-file hard cap), while oversized skill bodies and verbose frontmatter burn thousands of tokens on every turn.
2. **Broken cross-harness agent frontmatter:** Declaring Claude-specific `tools:` arrays (`Read`, `Grep`, `Glob`, `Bash`) in `.agents/agents/*.md` breaks Antigravity's subagent tool registry.
3. **Expensive prompt-cache cliffs:** Implicit KV-cache hit rates drop from **98.4%** (`0–5m`) to **~50%** (`30–120m`) and **6.9%** (`> 2h`). Sending one follow-up message on an idle `250k–400k` token thread silently re-bills the entire context uncached.
4. **Prose standards rot without checks:** Rules only hold when paired with `< 1s` CLI gates and pre-call lifecycle hooks.

---

## 3-Minute Quickstart

Requires **Node.js >= 26.15.1** (zero runtime dependencies, no Python required). Installing `@esotech/contextuate` provides both `contextuate` and the short CLI alias **`ctxu8`**.

```bash
# Install globally
npm install -g @esotech/contextuate

# Or via one-line installer
curl -fsSL https://contextuate.md/install.sh | bash
```

### 1. Enforce Budgets & Link `.agents/` in Your Repo

```bash
# Check AGENTS.md, SKILL.md, subagent, and .cache/codebase_index.md budgets
contextuate check-budgets

# Project canonical .agents/{skills,agents} to Claude, Codex, Grok, and Antigravity
contextuate link-agents
contextuate link-agents --check   # CI drift gate

# Optional: generate 1-line CLAUDE.md (@AGENTS.md) for Claude Code Projects
contextuate link-agents --claude-shim

# Generate <= 8 KB codebase index + auto-refresh git hooks
contextuate index-repo --ensure-ignore --install-hook

# < 1s debt sweep (unlinked workarounds, >= 8-case switches, >= 50 KB files, dup symbols)
contextuate debt-sweep --diff
```

### 2. Install Per-Harness Runtime Hooks

Install only what each harness on your machine supports:

```bash
# Inspect detected harnesses
contextuate hooks status

# Install Antigravity PreInvocation session-guard.mjs (stale-cache hard stop + inline nudge)
contextuate hooks install --harness antigravity
contextuate hooks check --harness antigravity

# Detached Antigravity Remote Control daemon restart / update (safe inside an active agent turn)
contextuate agy restart          # Detached stop + start (reloads sidebar/project config)
contextuate agy update           # Detached stop + `agy update` + start
contextuate agy status           # Read-only daemon, PID, lock, and log status
contextuate agy logs 30          # Tail recent restart logs

# Surface-safe Antigravity ConversationService CLI (also available via `ctxu8`)
ctxu8 agy conversation models    # List live models and thinking levels from `agy models`
ctxu8 agy conversation find "my thread" --json
ctxu8 agy conversation create --title "New Task" --model neon --thinking medium --prompt "..."
ctxu8 agy conversation archive <uuid-or-query>
ctxu8 agy conversation delete <uuid-or-query> --confirm <token>
```

---

## Modular Architecture

```text
contextuate/
├── standard/                        # Timeless, harness-neutral canon
│   ├── CORE.md                      # Hard budgets, AGENTS.md-only, .agents/ canon, No Silent Workarounds
│   ├── DOCS-LAYOUT.md               # docs/ (human) vs docs/ai/ (machine contracts) vs .cache/
│   ├── PROMPT-CACHING.md            # Static prefix rules, reload tiers, empirical LRU cache curve
│   └── MULTI-ROOT.md                # Hub-and-spoke placement & 2-pattern resources[0] rule
├── harnesses/                       # Segregated per-harness standards, hooks & orchestrators
│   ├── antigravity/                 # STANDARD.md, hooks/{hooks.json,session-guard.mjs}, skills/{gemini-orchestrator,ctxu8-agy-*}/
│   ├── claude/                      # STANDARD.md (incl. Projects @AGENTS.md shim), hooks/, skills/claude-orchestrator/
│   └── codex/                       # STANDARD.md, skills/codex-orchestrator/
├── skills/
│   └── multi-harness-authoring/     # Authoring & managing skills + agents across global & repo scopes
├── cli/                             # Zero-dependency Node 26 CLI (@esotech/contextuate)
│   ├── contextuate.mjs              # Unified bin entrypoint
│   ├── link-agents.mjs              # .agents/ -> all harnesses, bans tools:, Win32 junctions, AGY 2.0 JSON
│   ├── check-budgets.mjs            # Hard size, description, and skill-collision checks
│   ├── debt-sweep.mjs               # < 1s deterministic code-debt scanner
│   ├── index-repo.mjs               # < 1s .cache/codebase_index.md (<= 8 KB) + git hooks
│   ├── hooks.mjs                    # Per-harness hook install / check / uninstall / status
│   ├── agy.mjs                      # Detached Antigravity Remote Control restart, update, status, logs
│   └── agy-conversation.mjs         # Surface-safe Antigravity ConversationService CLI (find/list/get/create/update/archive/delete/copy)
├── docs/                            # GitHub Pages -> https://contextuate.md/
└── tests/                           # Zero-dependency Node 26 unit tests & strict public-boundary leak gate
```

---

## Running Tests

```bash
npm test                 # Node CLI, session-guard hook, and public-boundary tests
npm run check:budgets    # Validate this repository against its own v3 budgets
npm run debt:sweep       # Run debt-sweep against this repository
```

---

## License

MIT — see [LICENSE](LICENSE).

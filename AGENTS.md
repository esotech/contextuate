# Contextuate v3 (`AGENTS.md`)

Public, vendor-neutral open-source repository for **Contextuate v3** (`@esotech/contextuate`, MIT).

## Hard Invariants

1. **Public Boundary (Zero Leakage):** Never commit private company products, internal CLIs, personal fleet hostnames, internal domains, private LAN IPs, or personal workspace paths. Verify with `npm run test:boundary`.
2. **Zero Runtime Dependencies (Node.js Only — Never Python):** All CLI commands (`cli/*.mjs`) and lifecycle hooks (`harnesses/*/hooks/*.mjs`) must be standardized on zero-dependency Node.js 26 LTS ESM (`node:*` built-ins only). Never write hooks in Python or introduce secondary runtimes; Node.js is already required by the package and keeps hooks portable across macOS, Linux, and Windows.
3. **Self-Enforced Budgets:** Keep this file `<= 6 KB`, every `SKILL.md` body `<= 3.5 KB` and `description <= 240` chars, and `.cache/codebase_index.md <= 8 KB`. Verify with `npm run check:budgets`.
4. **No Silent Workarounds:** Tag approved temporary workarounds `WORKAROUND(esotech/contextuate#N): ...` and run `npm run debt:sweep`.
5. **Structured User Config (`~/.contextuate/config.json`):** Whenever adding a new hook, guard, or configurable CLI feature, always add a structured, self-documenting settings block in `cli/runtime-config.mjs` (`~/.contextuate/config.json`, e.g. `hooks.<name>.{enabled, stages, settings}`) with descriptive field names and safe defaults so users can inspect and override every knob cleanly.
6. **Local Install Smoke Test Before Release:** Before cutting or merging a release PR, always test installing locally on the dev machine (`node cli/contextuate.mjs hooks install --harness antigravity --no-update-check && node cli/contextuate.mjs hooks check --harness antigravity --no-update-check`) and verify `npm pack --dry-run` includes all bundled hooks and skills.

## Commands

| Task | Command |
|---|---|
| Run all tests | `npm test` |
| Public-boundary leak gate | `npm run test:boundary` |
| Check repo budgets | `npm run check:budgets` |
| Run debt sweep | `npm run debt:sweep` |
| Local install smoke test | `node cli/contextuate.mjs hooks install --harness antigravity --no-update-check && node cli/contextuate.mjs hooks check --harness antigravity --no-update-check` |
| Generate local index | `node cli/contextuate.mjs index-repo .` |

## Architecture Map

- `standard/` — Harness-neutral standards (`CORE.md`, `DOCS-LAYOUT.md`, `PROMPT-CACHING.md`, `MULTI-ROOT.md`).
- `harnesses/{antigravity,claude,codex}/` — Segregated per-harness standards, hooks, and skills (`gemini-orchestrator`, `gemini-forkestrator`, `ctxu8-agy-conversations`, `ctxu8-agy-daemon`, `claude-orchestrator`, `codex-orchestrator`).
- `skills/multi-harness-authoring/` — Cross-harness authoring skill + frontmatter reference matrix.
- `cli/` — Zero-dependency Node 26 ESM CLI (`contextuate` / `ctxu8`: `link-agents`, `check-budgets`, `debt-sweep`, `index-repo`, `hooks`, `agy`, `agy conversation`, `agy fork`).
- `docs/` — GitHub Pages site (`https://contextuate.md/`).
- `tests/` — Zero-dependency Node 26 unit suites (`node --test`) and `public-boundary.test.js`.

# Contextuate v3 (`AGENTS.md`)

Public, vendor-neutral open-source repository for **Contextuate v3** (`@esotech/contextuate`, MIT).

## Hard Invariants

1. **Public Boundary (Zero Leakage):** Never commit private company products, internal CLIs, personal fleet hostnames, internal domains, private LAN IPs, or personal workspace paths. Verify with `npm run test:boundary`.
2. **Zero Runtime Dependencies:** `cli/*.mjs` must use only Node 26 LTS built-ins (`node:*`); `harnesses/antigravity/hooks/session-guard.py` must use only the Python 3 standard library.
3. **Self-Enforced Budgets:** Keep this file `<= 6 KB`, every `SKILL.md` body `<= 3.5 KB` and `description <= 240` chars, and `.cache/codebase_index.md <= 8 KB`. Verify with `npm run check:budgets`.
4. **No Silent Workarounds:** Tag approved temporary workarounds `WORKAROUND(esotech/contextuate#N): ...` and run `npm run debt:sweep`.

## Commands

| Task | Command |
|---|---|
| Run all tests (Node + Python) | `npm test` |
| Public-boundary leak gate | `npm run test:boundary` |
| Check repo budgets | `npm run check:budgets` |
| Run debt sweep | `npm run debt:sweep` |
| Generate local index | `node cli/contextuate.mjs index-repo .` |

## Architecture Map

- `standard/` — Harness-neutral standards (`CORE.md`, `DOCS-LAYOUT.md`, `PROMPT-CACHING.md`, `MULTI-ROOT.md`).
- `harnesses/{antigravity,claude,codex,gemini-cli}/` — Segregated per-harness standards, hooks, and orchestrator skills.
- `skills/multi-harness-authoring/` — Cross-harness authoring skill + frontmatter reference matrix.
- `cli/` — Zero-dependency Node 26 ESM CLI (`link-agents`, `check-budgets`, `debt-sweep`, `index-repo`, `hooks`).
- `docs/` — GitHub Pages site (`https://contextuate.md/`).
- `tests/` — Node unit suites (`node --test`), Python hook suite (`unittest`), and `public-boundary.test.js`.

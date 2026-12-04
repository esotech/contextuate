# Gemini CLI Harness Standard (`harnesses/gemini-cli/STANDARD.md`)

Harness-specific instruction discovery and subagent wrapper conventions for standalone **Gemini CLI**.

## 1. Additive `context.fileName` Configuration

Standalone Gemini CLI historically looks for `GEMINI.md` by default. Rather than creating `GEMINI.md` symlinks in every repository, configure Gemini CLI globally (or per project) in `~/.gemini/settings.json` to include `AGENTS.md` additively:

```json
{
  "context": {
    "fileName": ["AGENTS.md", "GEMINI.md"]
  }
}
```

- Preserves compatibility with any existing global `GEMINI.md` while allowing every repository to ship **`AGENTS.md` as its sole root instruction file**.
- Do not add `GEMINI.md` symlinks to new repositories.

## 2. Local Subagent Wrappers (`.gemini/agents/*.md`)

Gemini CLI discovers repository-scoped local subagents under `.gemini/agents/<id>.md` with YAML frontmatter (`name`, `description`, `kind: local`, `model: inherit`, `temperature`, `max_turns`).

- **Single source of truth:** Author subagents once in `.agents/agents/<id>.md` and generate thin `.gemini/agents/<id>.md` wrappers via `contextuate link-agents`.
- **Never duplicate instructions:** Generated wrappers point back to `.agents/agents/<id>.md` and `AGENTS.md` so edits never drift across harnesses.
- **Drift checks:** Run `contextuate link-agents --check` in CI to verify wrappers stay in sync and stale wrappers are pruned.

## 3. Budgets & Prompt-Cache Hygiene

- Keep repository `AGENTS.md <= 6 KB` (`<= 18 KB` for multi-platform libraries) and skill descriptions `<= 240` characters.
- Follow the static prefix rules and Clean Switch Rule in [`standard/PROMPT-CACHING.md`](../../standard/PROMPT-CACHING.md).

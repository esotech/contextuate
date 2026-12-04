---
name: multi-harness-authoring
description: >
  Author, scope, validate, and retire cross-harness skills and subagents across
  global user context and repositories without frontmatter breakage or bloat.
---

# Multi-Harness Authoring (`multi-harness-authoring`)

Canonical guide for creating, scoping, validating, and retiring **skills** and **subagents** across Antigravity, Claude Code, Codex, Gemini CLI, and Grok. Full harness matrix: [references/frontmatter-matrix.md](references/frontmatter-matrix.md).

## 1. Choose Scope: Global vs. Repository

| Scope | Skills Path | Agents Path | When to Use |
|---|---|---|---|
| **Repository** *(Default)* | `.agents/skills/<id>/SKILL.md` | `.agents/agents/<id>.md` | Domain workflows, repo build/deploy steps, repo-specific reviewers. |
| **Global User** | Harness global skills dir | Harness global agents dir | Cross-repo workstation tooling, universal engineering skills (e.g., orchestrators, authoring guides). |

**Rule:** Never put repo-specific skills in global scope (every unrelated session pays the frontmatter token tax), and never reuse a `<skill-id>` across both scopes.

## 2. Authoring a Skill (`SKILL.md`)

1. Pick a short kebab-case `<id>` (`a-z0-9-`) matching the directory name.
2. Write minimal YAML frontmatter:
   ```yaml
   ---
   name: <id>
   description: >
     One-sentence trigger + purpose (<= 240 chars).
   ---
   ```
3. Keep the body **`<= 3.5 KB`** — crisp checklists, tables, and commands. Move long specs, matrices, or examples into `references/*.md` (loaded on demand).
4. Keep the skill vendor-neutral unless it lives under a harness-specific bundle (`harnesses/<name>/skills/`).

## 3. Authoring a Subagent (`.agents/agents/<id>.md`)

1. Pick kebab-case `<id>` matching `<id>.md` (or `<id>/agent.md`).
2. Keep the file **`<= 2.5 KB`** with harness-neutral frontmatter:
   ```yaml
   ---
   name: <id>
   description: >
     Clear delegation trigger; include "read-only" for reviewers.
   disallowedTools: [Edit, Write]   # optional, for read-only roles
   ---
   ```
3. **Hard ban on `tools:` frontmatter:** Never declare Claude-specific `tools: [Read, Grep, Glob, Bash]` in `.agents/agents/*.md` — it breaks Antigravity's subagent tool registry.
4. Project into all harnesses via `contextuate link-agents` (never hand-edit `.claude/`, `.codex/`, `.gemini/`, or `.grok/` generated outputs).

## 4. Validation & Retirement

1. **Validate budgets & collisions:** `contextuate check-budgets`
2. **Link & verify adapters:** `contextuate link-agents` (and `contextuate link-agents --check` in CI)
3. **Retire cleanly:** Delete the canonical directory/file under `.agents/`, then re-run `contextuate link-agents` to automatically prune dangling symlinks and generated wrappers.
4. **Cache warning:** Editing `SKILL.md` frontmatter or `AGENTS.md` mutates the prompt prefix — start a fresh thread after structural authoring changes.

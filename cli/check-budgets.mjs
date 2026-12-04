#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFrontmatter } from './frontmatter.mjs';

export const BUDGETS = {
  GLOBAL_WARN_BYTES: 20 * 1024, // 20 KB
  GLOBAL_FAIL_BYTES: 24_000, // 24,000 bytes (hard truncation cap)
  REPO_AGENTS_BYTES: 6 * 1024, // 6 KB
  LIBRARY_AGENTS_BYTES: 18 * 1024, // 18 KB
  SKILL_BODY_BYTES: Math.floor(3.5 * 1024), // 3,584 bytes (3.5 KB)
  SKILL_DESC_CHARS: 240,
  SUBAGENT_BYTES: Math.floor(2.5 * 1024), // 2,560 bytes (2.5 KB)
  INDEX_BYTES: 8 * 1024, // 8 KB
};

function discoverSkillDirs(rootDir) {
  const found = [];
  if (!fs.existsSync(rootDir)) return found;
  for (const entry of fs.readdirSync(rootDir).sort()) {
    const skillMd = path.join(rootDir, entry, 'SKILL.md');
    if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
      found.push({ id: entry, path: skillMd });
    }
  }
  return found;
}

function discoverAgentFiles(agentsRoot) {
  const found = [];
  if (!fs.existsSync(agentsRoot)) return found;
  for (const entry of fs.readdirSync(agentsRoot).sort()) {
    const full = path.join(agentsRoot, entry);
    const st = fs.statSync(full);
    if (st.isFile() && entry.endsWith('.md')) {
      found.push({ id: entry.slice(0, -3), path: full });
    } else if (st.isDirectory()) {
      const nested = path.join(full, 'agent.md');
      if (fs.existsSync(nested) && fs.statSync(nested).isFile()) {
        found.push({ id: entry, path: nested });
      }
    }
  }
  return found;
}

export function runCheckBudgets(repoDir = '.', options = {}) {
  const repo = path.resolve(repoDir);
  const isLibrary = Boolean(options.library);
  const globalFile = options.globalFile ? path.resolve(options.globalFile) : null;
  const globalSkillsDir = options.globalSkillsDir ? path.resolve(options.globalSkillsDir) : null;
  const quiet = Boolean(options.quiet);

  const errors = [];
  const warnings = [];
  const checked = [];

  // 1. Optional global instructions file
  if (globalFile) {
    if (!fs.existsSync(globalFile)) {
      errors.push(`Global instructions file not found: ${globalFile}`);
    } else {
      const size = fs.statSync(globalFile).size;
      checked.push({ kind: 'global', path: globalFile, bytes: size });
      if (size >= BUDGETS.GLOBAL_FAIL_BYTES) {
        errors.push(
          `Global instructions ${globalFile} is ${size} bytes (fail >= ${BUDGETS.GLOBAL_FAIL_BYTES} bytes)`
        );
      } else if (size >= BUDGETS.GLOBAL_WARN_BYTES) {
        warnings.push(
          `Global instructions ${globalFile} is ${size} bytes (warn >= ${BUDGETS.GLOBAL_WARN_BYTES} bytes)`
        );
      }
    }
  }

  // 2. Repository AGENTS.md
  const agentsMd = path.join(repo, 'AGENTS.md');
  if (fs.existsSync(agentsMd)) {
    const size = fs.statSync(agentsMd).size;
    const limit = isLibrary ? BUDGETS.LIBRARY_AGENTS_BYTES : BUDGETS.REPO_AGENTS_BYTES;
    checked.push({ kind: 'agents-md', path: 'AGENTS.md', bytes: size });
    if (size > limit) {
      errors.push(
        `AGENTS.md is ${size} bytes (limit <= ${limit} bytes${isLibrary ? ' [library]' : ''})`
      );
    }
  }

  // 3. Skills (.agents/skills/, plus repo-shipped skills/ and harnesses/*/skills/)
  const skillRoots = [
    path.join(repo, '.agents', 'skills'),
    path.join(repo, 'skills'),
  ];
  const harnessesDir = path.join(repo, 'harnesses');
  if (fs.existsSync(harnessesDir)) {
    for (const h of fs.readdirSync(harnessesDir).sort()) {
      const candidate = path.join(harnessesDir, h, 'skills');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        skillRoots.push(candidate);
      }
    }
  }

  const seenSkillNames = new Map();
  if (globalSkillsDir && fs.existsSync(globalSkillsDir)) {
    for (const { id, path: p } of discoverSkillDirs(globalSkillsDir)) {
      seenSkillNames.set(id, p);
    }
  }

  for (const root of skillRoots) {
    for (const { id, path: skillMd } of discoverSkillDirs(root)) {
      const rel = path.relative(repo, skillMd);
      if (seenSkillNames.has(id)) {
        errors.push(`Skill name collision "${id}": ${rel} conflicts with ${seenSkillNames.get(id)}`);
      } else {
        seenSkillNames.set(id, rel);
      }

      let parsed;
      try {
        parsed = parseFrontmatter(skillMd);
      } catch (err) {
        errors.push(`${rel}: ${err.message}`);
        continue;
      }

      const { data, body } = parsed;
      const bodyBytes = Buffer.byteLength(body, 'utf8');
      const desc = String(data.description || '').trim();
      checked.push({ kind: 'skill', path: rel, bodyBytes, descChars: desc.length });

      if (data.name !== id) {
        errors.push(`${rel}: frontmatter name "${data.name}" must equal folder "${id}"`);
      }
      if (!desc) {
        errors.push(`${rel}: missing description frontmatter`);
      } else if (desc.length > BUDGETS.SKILL_DESC_CHARS) {
        errors.push(
          `${rel}: description is ${desc.length} chars (limit <= ${BUDGETS.SKILL_DESC_CHARS} chars)`
        );
      }
      if (bodyBytes > BUDGETS.SKILL_BODY_BYTES) {
        errors.push(
          `${rel}: body is ${bodyBytes} bytes (limit <= ${BUDGETS.SKILL_BODY_BYTES} bytes / 3.5 KB)`
        );
      }
      if (Object.prototype.hasOwnProperty.call(data, 'tools')) {
        errors.push(`${rel}: forbidden frontmatter key "tools"`);
      }
    }
  }

  // 4. Subagents (.agents/agents/)
  for (const { id, path: agentMd } of discoverAgentFiles(path.join(repo, '.agents', 'agents'))) {
    const rel = path.relative(repo, agentMd);
    const size = fs.statSync(agentMd).size;
    checked.push({ kind: 'subagent', path: rel, bytes: size });
    if (size > BUDGETS.SUBAGENT_BYTES) {
      errors.push(`${rel}: size is ${size} bytes (limit <= ${BUDGETS.SUBAGENT_BYTES} bytes / 2.5 KB)`);
    }
    try {
      const { data } = parseFrontmatter(agentMd);
      if (data.name !== id) {
        errors.push(`${rel}: frontmatter name "${data.name}" must equal "${id}"`);
      }
      if (Object.prototype.hasOwnProperty.call(data, 'tools')) {
        errors.push(`${rel}: forbidden frontmatter key "tools" (breaks cross-harness tool registries)`);
      }
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
    }
  }

  // 5. Generated .cache/codebase_index.md (if present)
  const indexPath = path.join(repo, '.cache', 'codebase_index.md');
  if (fs.existsSync(indexPath)) {
    const size = fs.statSync(indexPath).size;
    checked.push({ kind: 'index', path: '.cache/codebase_index.md', bytes: size });
    if (size > BUDGETS.INDEX_BYTES) {
      errors.push(
        `.cache/codebase_index.md is ${size} bytes (limit <= ${BUDGETS.INDEX_BYTES} bytes / 8 KB)`
      );
    }
  }

  if (!quiet) {
    for (const w of warnings) console.warn(`WARN: ${w}`);
    for (const e of errors) console.error(`FAIL: ${e}`);
    console.log(
      `check-budgets (${path.basename(repo)}): ${checked.length} checked, ${warnings.length} warnings, ${errors.length} errors`
    );
  }

  return { ok: errors.length === 0, errors, warnings, checked };
}

export function parseBudgetArgs(argv) {
  let repo = '.';
  let library = false;
  let globalFile = null;
  let globalSkillsDir = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--library') {
      library = true;
    } else if (arg === '--global' && i + 1 < argv.length) {
      globalFile = argv[++i];
    } else if (arg === '--global-skills' && i + 1 < argv.length) {
      globalSkillsDir = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (!arg.startsWith('-')) {
      repo = arg;
    }
  }
  return { repo, library, globalFile, globalSkillsDir };
}

export function printBudgetHelp() {
  console.log(`Usage: contextuate check-budgets [repo-dir] [options]

Enforce hard Contextuate v3 file-size, frontmatter, and collision budgets.

Options:
  --library                 Allow repo AGENTS.md up to 18 KB (default 6 KB)
  --global <file>           Also check compiled global instructions (warn >= 20 KB, fail >= 24 KB)
  --global-skills <dir>     Check for skill-name collisions against a global skills directory
  -h, --help                Show this help`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseBudgetArgs(process.argv.slice(2));
  if (parsed.help) {
    printBudgetHelp();
    process.exit(0);
  }
  const res = runCheckBudgets(parsed.repo, parsed);
  process.exit(res.ok ? 0 : 1);
}

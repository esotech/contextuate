#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SRC_EXT = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.vue', '.swift', '.rs', '.py', '.go', '.sh',
]);
const IGNORE_SEG = new Set([
  'node_modules', 'dist', 'build', '.build', 'releases', 'vendor', 'fixtures', '.cache',
]);

const LINKED_RE = /\bWORKAROUND\([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\)/;
const COMMENT_DEBT_RE =
  /(?:\/\/|#|\/\*|<!--)\s*.*\b(TODO|FIXME|HACK|XXX|KLUDGE|WORKAROUND|TEMP(?:ORARY)?\s+(?:FIX|HACK|SHIM|WORKAROUND)|for\s+now|quick\s+fix|shim\s+for)\b/i;
const TYPE_RE =
  /^(?:export\s+)?(?:public\s+|internal\s+|final\s+)*(?:class|struct|actor|enum|interface|protocol)\s+([A-Z][A-Za-z0-9_]{2,})/;
const IGNORED_SYMBOLS = new Set([
  'CodingKeys', 'LegacyCodingKeys', 'Error', 'State', 'Action', 'Props', 'Kind',
]);

function listSourceFiles(repo, diffMode, diffRef) {
  const args = diffMode
    ? ['diff', '--name-only', '--diff-filter=ACMR', diffRef]
    : ['ls-files'];
  const out = execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((rel) => {
      const ext = path.extname(rel).toLowerCase();
      if (!SRC_EXT.has(ext)) return false;
      const parts = rel.split(/[\\/]/);
      return !parts.some((p) => IGNORE_SEG.has(p));
    });
}

export function runDebtSweep(repoDir = '.', options = {}) {
  const repo = path.resolve(repoDir);
  const diffMode = Boolean(options.diff);
  const diffRef = options.diffRef || 'HEAD~1';
  const strict = Boolean(options.strict);
  const quiet = Boolean(options.quiet);

  const files = listSourceFiles(repo, diffMode, diffRef);
  const unlinkedComments = [];
  const linkedWorkarounds = [];
  const longSwitches = [];
  const megaFiles = [];
  const symbols = new Map();

  for (const rel of files) {
    const full = path.join(repo, rel);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (!stat.isFile()) continue;
    if (rel.endsWith('.min.js') || rel.endsWith('.min.mjs') || rel.endsWith('.min.css')) continue;

    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split('\n');
    const avgLen = lines.length ? text.length / lines.length : 0;
    if (avgLen > 400) continue;

    if (stat.size >= 50 * 1024) {
      megaFiles.push({ rel, kb: Number((stat.size / 1024).toFixed(1)) });
    }

    let inSwitch = false;
    let swLine = 0;
    let swDepth = 0;
    let swCases = 0;
    let depth = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const ln = i + 1;

      if (LINKED_RE.test(line)) {
        linkedWorkarounds.push(`${rel}:${ln}: ${line.trim().slice(0, 110)}`);
      } else if (COMMENT_DEBT_RE.test(line)) {
        unlinkedComments.push(`${rel}:${ln}: ${line.trim().slice(0, 110)}`);
      }

      const tm = line.match(TYPE_RE);
      if (tm) {
        const name = tm[1];
        if (!IGNORED_SYMBOLS.has(name)) {
          if (!symbols.has(name)) symbols.set(name, new Set());
          symbols.get(name).add(rel);
        }
      }

      const opens = (line.match(/\{/g) || []).length;
      const closes = (line.match(/\}/g) || []).length;
      if (!inSwitch && /\bswitch\s*\(?/.test(line) && opens > 0) {
        inSwitch = true;
        swLine = ln;
        swDepth = depth + 1;
        swCases = 0;
      }
      depth += opens - closes;
      if (inSwitch) {
        if (/^\s*case\b/.test(line)) swCases++;
        if (depth < swDepth) {
          if (swCases >= 8) longSwitches.push(`${rel}:${swLine} (${swCases} cases)`);
          inSwitch = false;
        }
      }
    }
  }

  const dupSymbols = [...symbols.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([name, set]) => ({ name, files: [...set].sort() }));

  megaFiles.sort((a, b) => b.kb - a.kb);

  const reportLines = [
    `# Debt Sweep: ${path.basename(repo)} (${files.length} files${diffMode ? `, diff ${diffRef}` : ''})`,
    '',
    `## 1. Unlinked Workaround / Debt Comments (${unlinkedComments.length})`,
    ...unlinkedComments.slice(0, 30).map((x) => `- ${x}`),
    ...(unlinkedComments.length > 30 ? [`- ... +${unlinkedComments.length - 30} more`] : []),
    '',
    `## 2. Tracked WORKAROUND(repo#N) Tags (${linkedWorkarounds.length})`,
    ...linkedWorkarounds.slice(0, 15).map((x) => `- ${x}`),
    '',
    `## 3. Linear Switch Chains >= 8 Cases (${longSwitches.length})`,
    ...longSwitches.slice(0, 20).map((x) => `- ${x}`),
    '',
    `## 4. Oversized Files >= 50 KB (${megaFiles.length})`,
    ...megaFiles.slice(0, 15).map((x) => `- ${x.rel} (${x.kb.toFixed(1)} KB)`),
    '',
    `## 5. Duplicate Top-Level Symbols (${dupSymbols.length})`,
    ...dupSymbols.slice(0, 15).map((x) => `- ${x.name}: ${x.files.join(', ')}`),
  ];

  const report = reportLines.join('\n');
  if (!quiet) console.log(report);

  return {
    ok: !(strict && unlinkedComments.length > 0),
    filesScanned: files.length,
    unlinkedComments,
    linkedWorkarounds,
    longSwitches,
    megaFiles,
    dupSymbols,
    report,
  };
}

export function parseDebtArgs(argv) {
  let repo = '.';
  let diff = false;
  let diffRef = 'HEAD~1';
  let strict = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--diff') {
      diff = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        diffRef = argv[++i];
      }
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (!arg.startsWith('-')) {
      repo = arg;
    }
  }
  return { repo, diff, diffRef, strict };
}

export function printDebtHelp() {
  console.log(`Usage: contextuate debt-sweep [repo-dir] [options]

Fast (<1s), read-only deterministic code-debt sweep for any git repository.

Options:
  --diff [ref]   Scan only files changed since ref (default: HEAD~1)
  --strict       Exit 1 if any unlinked workaround/debt comments are found
  -h, --help     Show this help`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseDebtArgs(process.argv.slice(2));
  if (parsed.help) {
    printDebtHelp();
    process.exit(0);
  }
  try {
    const res = runDebtSweep(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`debt-sweep error: ${err.message}`);
    process.exit(1);
  }
}

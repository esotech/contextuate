#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, 'contextuate.mjs');

const MAX_INDEX_BYTES = 8 * 1024; // 8 KB hard cap
const SRC_EXT = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.vue', '.php', '.swift', '.rs', '.py', '.go', '.sh',
]);
const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.build', 'vendor', '.cache', '__pycache__',
]);
const IGNORED_SYMBOLS = new Set([
  'main', 'init', 'setup', 'teardown', 'cleanup', 'reset', 'clear', 'render',
  'update', 'create', 'destroy', 'close', 'open', 'start', 'stop', 'run',
  'parse', 'help', 'default', 'constructor', '__construct', '__destruct',
  '__tostring', 'codingkeys', 'legacycodingkeys', 'error', 'state', 'action',
  'props', 'kind',
]);

const JS_LIKE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.vue']);
const COMPACTION_TIERS = [
  { maxDirs: 30, maxEntrypoints: 30, maxHelperFiles: 30, maxHelpersPerFile: 6, maxDups: 20, maxDupLocs: 6 },
  { maxDirs: 20, maxEntrypoints: 20, maxHelperFiles: 22, maxHelpersPerFile: 5, maxDups: 15, maxDupLocs: 4 },
  { maxDirs: 15, maxEntrypoints: 12, maxHelperFiles: 15, maxHelpersPerFile: 4, maxDups: 10, maxDupLocs: 3 },
  { maxDirs: 10, maxEntrypoints: 8, maxHelperFiles: 10, maxHelpersPerFile: 3, maxDups: 6, maxDupLocs: 2 },
  { maxDirs: 6, maxEntrypoints: 5, maxHelperFiles: 6, maxHelpersPerFile: 2, maxDups: 4, maxDupLocs: 2 },
  { maxDirs: 4, maxEntrypoints: 3, maxHelperFiles: 3, maxHelpersPerFile: 2, maxDups: 2, maxDupLocs: 2 },
];

const EXTRACTORS = {
  js: {
    typeRe: /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Z][A-Za-z0-9_]{2,})\b/,
    fnRe: /^\s*export\s+(?:(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=)/,
  },
  '.py': {
    typeRe: /^\s*class\s+([A-Z][A-Za-z0-9_]{2,})\b/,
    fnRe: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  },
  '.php': {
    typeRe: /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Z][A-Za-z0-9_]{2,})\b/,
    fnRe: /^\s*(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  },
  '.go': {
    typeRe: /^\s*type\s+([A-Z][A-Za-z0-9_]{2,})\s+(?:struct|interface)\b/,
    fnRe: /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(/,
  },
  '.rs': {
    typeRe: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Z][A-Za-z0-9_]{2,})\b/,
    fnRe: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/,
  },
  '.swift': {
    typeRe: /^\s*(?:(?:public|internal|private|fileprivate|open|final)\s+)*(?:class|struct|actor|enum|protocol)\s+([A-Z][A-Za-z0-9_]{2,})\b/,
    fnRe: /^\s*(?:(?:public|internal|private|fileprivate|open|static|class|mutating)\s+)*func\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/,
  },
  '.sh': {
    typeRe: null,
    fnRe: /^\s*(?:function\s+([A-Za-z_][A-Za-z0-9_-]*)(?:\s*\(\))?\s*\{|([A-Za-z_][A-Za-z0-9_-]*)\s*\(\)\s*\{)/,
  },
};

function extractSymbolsFromLine(line, ext) {
  const spec = JS_LIKE_EXT.has(ext) ? EXTRACTORS.js : EXTRACTORS[ext];
  if (!spec) return { typeName: null, fnName: null };
  let typeName = null;
  let fnName = null;
  if (spec.typeRe) {
    const tm = line.match(spec.typeRe);
    if (tm) typeName = tm[1];
  }
  if (spec.fnRe) {
    const fm = line.match(spec.fnRe);
    if (fm) fnName = fm[1] || fm[2] || null;
  }
  return { typeName, fnName };
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function getRepoFiles(repo) {
  try {
    const out = execFileSync(
      'git',
      ['-C', repo, 'ls-files', '--cached', '--others', '--exclude-standard'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    const listed = [
      ...new Set(
        out
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      ),
    ]
      .filter((rel) => {
        const parts = rel.split(/[\\/]/);
        if (parts.some((p) => IGNORE_DIRS.has(p))) return false;
        return fs.existsSync(path.join(repo, rel));
      })
      .sort();
    if (listed.length > 0) return listed;
  } catch {}
  return walkFiles(repo).sort();
}

function renderMarkdownTier({ repoName, fileCount, sortedDirs, entrypoints, helpers, dupSymbols }, tier) {
  const { maxDirs, maxEntrypoints, maxHelperFiles, maxHelpersPerFile, maxDups, maxDupLocs } = tier;
  const shownDirs = sortedDirs.slice(0, maxDirs);
  const shownEntries = entrypoints.slice(0, maxEntrypoints);
  const shownHelpers = helpers.slice(0, maxHelperFiles);
  const shownDups = dupSymbols.slice(0, maxDups);

  const sections = [
    `# Codebase Index: ${repoName}`,
    '',
    `> Auto-generated by \`contextuate index-repo\` (${fileCount} files, bounded <= 8 KB). Do not commit.`,
    '',
    '## 1. Directory Map',
    '',
    ...shownDirs.map(([dir, count]) => `- \`${dir}\` (${count} files)`),
    ...(sortedDirs.length > shownDirs.length ? [`- _(+${sortedDirs.length - shownDirs.length} more dirs)_`] : []),
    '',
    '## 2. Key Entrypoints & Contracts',
    '',
    ...shownEntries.map((rel) => `- \`${rel}\``),
    ...(entrypoints.length > shownEntries.length
      ? [`- _(+${entrypoints.length - shownEntries.length} more entrypoints)_`]
      : []),
    '',
    '## 3. Shared Helpers & Exported Functions',
    '',
    ...(shownHelpers.length > 0
      ? [
          ...shownHelpers.map((h) => {
            const names = h.names.slice(0, maxHelpersPerFile);
            const extra = h.names.length > names.length ? `, +${h.names.length - names.length}` : '';
            return `- \`${h.rel}\`: ${names.map((n) => `\`${n}\``).join(', ')}${extra}`;
          }),
          ...(helpers.length > shownHelpers.length
            ? [`- _(+${helpers.length - shownHelpers.length} more files)_`]
            : []),
        ]
      : ['- (none detected)']),
    '',
    '## 4. Duplicate Symbol Radar',
    '',
    ...(shownDups.length > 0
      ? [
          ...shownDups.map((d) => {
            const locs = d.locs.slice(0, maxDupLocs);
            const extra = d.locs.length > locs.length ? `, +${d.locs.length - locs.length} more` : '';
            return `- \`${d.name}\`: ${locs.join(', ')}${extra}`;
          }),
          ...(dupSymbols.length > shownDups.length
            ? [`- _(+${dupSymbols.length - shownDups.length} more duplicate symbols)_`]
            : []),
        ]
      : ['- (zero duplicate top-level symbols detected)']),
    '',
  ];

  return sections.join('\n');
}

function buildIndexMarkdown(repo, files) {
  const repoName = path.basename(repo);
  const topDirs = new Map();
  const entrypoints = [];
  const helpers = [];
  const symbols = new Map();

  for (const rel of files) {
    const parts = rel.split('/');
    const top = parts.length > 1 ? `${parts[0]}/` : '(root)';
    topDirs.set(top, (topDirs.get(top) || 0) + 1);

    if (
      rel === 'AGENTS.md' ||
      rel === 'package.json' ||
      rel === 'README.md' ||
      rel.startsWith('docs/ai/') ||
      rel.startsWith('cli/') ||
      rel.startsWith('standard/')
    ) {
      entrypoints.push(rel);
    }

    const ext = path.extname(rel).toLowerCase();
    if (!SRC_EXT.has(ext)) continue;
    const full = path.join(repo, rel);
    if (!fs.existsSync(full)) continue;
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 256 * 1024) continue;

    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split('\n');
    const exportedNames = [];
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const { typeName, fnName } = extractSymbolsFromLine(lines[i], ext);
      if (typeName && !IGNORED_SYMBOLS.has(typeName.toLowerCase())) {
        if (!symbols.has(typeName)) symbols.set(typeName, new Map());
        const fileMap = symbols.get(typeName);
        if (!fileMap.has(rel)) fileMap.set(rel, ln);
      }
      if (fnName && !fnName.startsWith('_')) {
        exportedNames.push(fnName);
        if (fnName.length >= 4 && !IGNORED_SYMBOLS.has(fnName.toLowerCase())) {
          if (!symbols.has(fnName)) symbols.set(fnName, new Map());
          const fileMap = symbols.get(fnName);
          if (!fileMap.has(rel)) fileMap.set(rel, ln);
        }
      }
    }
    if (exportedNames.length > 0) {
      helpers.push({ rel, names: [...new Set(exportedNames)] });
    }
  }

  const sortedDirs = [...topDirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const dupSymbols = [...symbols.entries()]
    .filter(([, fileMap]) => fileMap.size > 1)
    .map(([name, fileMap]) => ({
      name,
      locs: [...fileMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([file, line]) => `${file}:${line}`),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const payload = {
    repoName,
    fileCount: files.length,
    sortedDirs,
    entrypoints,
    helpers,
    dupSymbols,
  };

  let md = renderMarkdownTier(payload, COMPACTION_TIERS[0]);
  for (let i = 1; i < COMPACTION_TIERS.length && Buffer.byteLength(md, 'utf8') > MAX_INDEX_BYTES; i++) {
    md = renderMarkdownTier(payload, COMPACTION_TIERS[i]);
  }
  if (Buffer.byteLength(md, 'utf8') > MAX_INDEX_BYTES) {
    const suffix = '\n\n_(truncated to stay within 8 KB Contextuate v3 budget)_\n';
    const maxBody = MAX_INDEX_BYTES - Buffer.byteLength(suffix, 'utf8');
    let cut = md;
    while (Buffer.byteLength(cut, 'utf8') > maxBody) {
      cut = cut.slice(0, Math.floor(cut.length * 0.9));
    }
    const lastNl = cut.lastIndexOf('\n');
    md = (lastNl > 0 ? cut.slice(0, lastNl) : cut) + suffix;
  }
  return md;
}

const HOOK_MARKER = '# contextuate-index-repo-hook';

function shSingleQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

function buildHookSnippet() {
  const nodeBin = process.platform === 'win32' ? process.execPath.replace(/\\/g, '/') : process.execPath;
  const cliPath = process.platform === 'win32' ? CLI_ENTRY.replace(/\\/g, '/') : CLI_ENTRY;
  return `
${HOOK_MARKER}
if command -v contextuate >/dev/null 2>&1; then
  contextuate index-repo --quiet >/dev/null 2>&1 || true
elif [ -x ${shSingleQuote(nodeBin)} ] && [ -f ${shSingleQuote(cliPath)} ]; then
  ${shSingleQuote(nodeBin)} ${shSingleQuote(cliPath)} index-repo --quiet >/dev/null 2>&1 || true
fi
`;
}

function installGitHooks(repo) {
  const hooksDirRaw = execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'hooks'], {
    encoding: 'utf8',
  }).trim();
  const hooksDir = path.isAbsolute(hooksDirRaw) ? hooksDirRaw : path.resolve(repo, hooksDirRaw);
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookSnippet = buildHookSnippet();

  const installed = [];
  for (const hookName of ['post-checkout', 'post-merge']) {
    const hookFile = path.join(hooksDir, hookName);
    let content = '';
    if (fs.existsSync(hookFile)) {
      content = fs.readFileSync(hookFile, 'utf8');
      if (content.includes(HOOK_MARKER)) {
        installed.push({ hook: hookName, path: hookFile, status: 'unchanged' });
        continue;
      }
      content = content.trimEnd() + '\n' + hookSnippet;
    } else {
      content = '#!/usr/bin/env sh\n' + hookSnippet.trimStart();
    }
    fs.writeFileSync(hookFile, content, { encoding: 'utf8', mode: 0o755 });
    try {
      fs.chmodSync(hookFile, 0o755);
    } catch {}
    installed.push({ hook: hookName, path: hookFile, status: 'installed' });
  }
  return installed;
}

export function runIndexRepo(repoDir = '.', options = {}) {
  const repo = path.resolve(repoDir);
  const quiet = Boolean(options.quiet);
  const installHook = Boolean(options.installHook);
  const ensureIgnore = Boolean(options.ensureIgnore);

  const files = getRepoFiles(repo);
  const md = buildIndexMarkdown(repo, files);
  const outPath = path.join(repo, '.cache', 'codebase_index.md');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, md, 'utf8');

  let ignoreUpdated = false;
  if (ensureIgnore) {
    const ignoreFile = path.join(repo, '.ignore');
    const cur = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8') : '';
    if (!cur.split(/\r?\n/).some((line) => line.trim() === '!.cache/')) {
      fs.writeFileSync(ignoreFile, (cur ? cur.trimEnd() + '\n' : '') + '!.cache/\n', 'utf8');
      ignoreUpdated = true;
    }
  }

  let hooksInstalled = [];
  if (installHook) {
    hooksInstalled = installGitHooks(repo);
  }

  const bytes = Buffer.byteLength(md, 'utf8');
  if (!quiet) {
    console.log(
      `index-repo (${path.basename(repo)}): wrote .cache/codebase_index.md (${bytes} bytes, ${files.length} files)`
    );
    if (hooksInstalled.length) {
      for (const h of hooksInstalled) {
        console.log(`git hook ${h.hook}: ${h.status} (${h.path})`);
      }
    }
  }

  return {
    ok: bytes <= MAX_INDEX_BYTES,
    outputPath: outPath,
    bytes,
    fileCount: files.length,
    ignoreUpdated,
    hooksInstalled,
  };
}

export function parseIndexArgs(argv) {
  let repo = '.';
  let installHook = false;
  let ensureIgnore = false;
  let quiet = false;

  for (const arg of argv) {
    if (arg === '--install-hook') {
      installHook = true;
    } else if (arg === '--ensure-ignore') {
      ensureIgnore = true;
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (!arg.startsWith('-')) {
      repo = arg;
    }
  }
  return { repo, installHook, ensureIgnore, quiet };
}

export function printIndexHelp() {
  console.log(`Usage: contextuate index-repo [repo-dir] [options]

Generate .cache/codebase_index.md (<= 8 KB) with directory map, shared helpers,
and Duplicate Symbol Radar.

Options:
  --install-hook    Install git post-checkout & post-merge hooks (worktree-aware)
  --ensure-ignore   Ensure .ignore contains "!.cache/" for ripgrep visibility
  --quiet           Suppress stdout output
  -h, --help        Show this help`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseIndexArgs(process.argv.slice(2));
  if (parsed.help) {
    printIndexHelp();
    process.exit(0);
  }
  try {
    const res = runIndexRepo(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`index-repo error: ${err.message}`);
    process.exit(1);
  }
}

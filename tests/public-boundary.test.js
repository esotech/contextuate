import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.pdf', '.woff2']);

// Generic public-boundary checks only; private/company-specific patterns
// are supplied via the CONTEXTUATE_BOUNDARY_DENYLIST environment variable / CI secret.
const BASE_FORBIDDEN_PATTERNS = [
  { label: 'private LAN IP', re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  { label: 'personal macOS/Linux home path', re: /\/Users\/[a-z0-9_-]+\/|~\/Shared\/|~\/environment\//i },
  { label: 'retired v2 artifacts', re: /\b(SIBYL|documentation-expert)\b/ },
];

export function parseExtraDenylist(raw = '') {
  const entries = String(raw || '')
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  const patterns = [];
  for (const entry of entries) {
    const regexLiteral = entry.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexLiteral) {
      patterns.push({
        label: 'custom boundary denylist',
        re: new RegExp(regexLiteral[1], regexLiteral[2] || 'i'),
      });
      continue;
    }
    const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    patterns.push({
      label: 'custom boundary denylist',
      re: new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i'),
    });
  }
  return patterns;
}

function getForbiddenPatterns(env = process.env) {
  return [...BASE_FORBIDDEN_PATTERNS, ...parseExtraDenylist(env.CONTEXTUATE_BOUNDARY_DENYLIST)];
}

function walkRepo(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepo(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!BINARY_EXT.has(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

test('public-boundary: zero private, internal company, or personal fleet identifiers in repository', () => {
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const files = walkRepo(REPO_ROOT).filter((f) => path.resolve(f) !== selfPath);
  const patterns = getForbiddenPatterns(process.env);
  const violations = [];

  for (const full of files) {
    const rel = path.relative(REPO_ROOT, full);
    // Allow historical mention in CHANGELOG.md only for removed v2 artifact names
    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const { label, re } of patterns) {
        if (rel === 'CHANGELOG.md' && label === 'retired v2 artifacts') continue;
        const m = line.match(re);
        if (m) {
          violations.push(`${rel}:${i + 1} [${label}]: matched "${m[0]}"`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Public-boundary gate failed with ${violations.length} violation(s):\n${violations.join('\n')}`
  );
});

test('public-boundary: parses CONTEXTUATE_BOUNDARY_DENYLIST literal and regex patterns', () => {
  const raw = [
    '# comment line should be ignored',
    '',
    'canary-secret-token, canary.internal',
    '/canary_regex_[0-9]+/i',
  ].join('\n');

  const patterns = parseExtraDenylist(raw);
  assert.equal(patterns.length, 3);
  assert.equal(patterns[0].re.test('found canary-secret-token in config'), true);
  assert.equal(patterns[0].re.test('canary-secret-token-extra'), false);
  assert.equal(patterns[1].re.test('https://canary.internal/api'), true);
  assert.equal(patterns[2].re.test('CANARY_REGEX_42'), true);
  assert.equal(patterns[2].re.test('canary_regex_none'), false);
});

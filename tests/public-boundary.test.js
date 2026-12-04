import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.cache', '__pycache__']);
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.pdf', '.woff2']);

// Forbidden private/internal company products, internal CLIs, personal fleet hostnames,
// internal domains, private LAN IPs, and personal home paths.
// Constructed as regexes so this gate catches any accidental leakage in public files.
const FORBIDDEN_PATTERNS = [
  { label: 'internal company product/CLI', re: /\b(tldcrm|tldialer|tldtoolkit|tldterraform|tldnode|tldnxs|ecli|chiron)\b/i },
  { label: 'personal fleet hostnames', re: /\b(bolcain|teallach|faelan|briocht|scath|croi)\b/i },
  { label: 'personal fleet tooling/domains', re: /\b(triur|antriurd|tairseach|tuath|naonur|faire|gei\.lt)\b/i },
  { label: 'private LAN IP', re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  { label: 'personal macOS/Linux home path', re: /\/Users\/[a-z0-9_-]+\/|~\/Shared\/|~\/environment\//i },
  { label: 'retired v2 artifacts', re: /\b(SIBYL|documentation-expert)\b/ },
];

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
  const violations = [];

  for (const full of files) {
    const rel = path.relative(REPO_ROOT, full);
    // Allow historical mention in CHANGELOG.md only for removed v2 artifact names
    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const { label, re } of FORBIDDEN_PATTERNS) {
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

import fs from 'node:fs';

/**
 * Parse simple YAML frontmatter from a Markdown file.
 * Zero-dependency parser supporting single-line scalars, folded/literal blocks,
 * and inline bracket lists (e.g. `[Edit, Write]`).
 */
export function parseFrontmatter(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  return parseFrontmatterText(text, filePath);
}

export function parseFrontmatterText(text, label = '<input>') {
  const normalized = text.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`${label}: missing YAML frontmatter`);
  }
  const data = {};
  let curKey = null;
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) {
      curKey = kv[1];
      const val = kv[2].trim();
      data[curKey] =
        val === '>' || val === '|-' || val === '|' || val === '>-'
          ? ''
          : val.replace(/^(['"])(.*)\1$/, '$2');
    } else if (curKey && /^\s+/.test(line)) {
      const trimmed = line.trim();
      if (trimmed) {
        data[curKey] = (data[curKey] ? `${data[curKey]} ` : '') + trimmed;
      }
    }
  }
  return { data, body: match[2], raw: normalized };
}

export function parseInlineList(value) {
  if (!value) return [];
  return String(value)
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) => s.trim().replace(/^(['"])(.*)\1$/, '$2'))
    .filter(Boolean);
}

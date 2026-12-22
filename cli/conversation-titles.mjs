/**
 * Shared zero-dependency conversation title formatting & date-stamping primitives.
 * Used by both `cli/agy-conversation.mjs` (stamp, copy, rollover title carry-over)
 * and `cli/agy-fork.mjs` (Forkestrator `[PX/N]` phase prefixes and close stamping)
 * so date brackets, phase prefixes, and `Copy of ` prefixes compose idempotently.
 */

export const STAMP_MODES = Object.freeze(['range', 'last', 'created', 'off']);
const VALID_STAMP_MODE_SET = new Set(STAMP_MODES);

const LEADING_DATE_BRACKET_RE =
  /^\[\d{4}-\d{2}-\d{2}(?:\.\.(?:\d{4}-)?\d{2}-\d{2})?\]\s*/;
const LEADING_COPY_OF_RE = /^copy\s+of\s+/i;
const PHASE_PREFIX_RE = /^\[?\s*(?:phase|p)\s*\d+(?:\s*\/\s*\d+)?\s*(?:\]|[:—–-])\s*/i;

/**
 * Validate and normalize a date-stamping mode (`range` | `last` | `created` | `off`).
 * When `strict` is true, throws on invalid non-empty values; otherwise returns `fallback`.
 */
export function normalizeStampMode(raw, fallback = 'range', { strict = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const val = String(raw).trim().toLowerCase();
  if (VALID_STAMP_MODE_SET.has(val)) return val;
  if (strict) {
    throw new Error(
      `Invalid stamp mode "${raw}". Expected one of: ${STAMP_MODES.join(', ')}.`,
    );
  }
  return fallback;
}

/**
 * Format an ISO timestamp or Date as a local calendar date `YYYY-MM-DD`.
 * Returns `''` when input is empty or unparseable.
 */
export function formatLocalDate(input) {
  if (input === undefined || input === null || input === '') return '';
  const d = input instanceof Date ? input : new Date(input);
  if (!Number.isFinite(d.getTime())) return '';
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Compute the local calendar date bracket for a conversation:
 * - Same day:              `[YYYY-MM-DD]`
 * - Multi-day (same year): `[YYYY-MM-DD..MM-DD]`
 * - Multi-day (cross-year): `[YYYY-MM-DD..YYYY-MM-DD]`
 * Returns `''` when mode is `'off'` or no valid timestamp is available.
 */
export function formatDateBracket({ createTime, updateTime, mode = 'range', now = null } = {}) {
  const effectiveMode = normalizeStampMode(mode, 'range');
  if (effectiveMode === 'off') return '';

  const created = formatLocalDate(createTime);
  const updated = formatLocalDate(updateTime);
  const fallback = !created && !updated && now ? formatLocalDate(now) : '';

  if (effectiveMode === 'created') {
    const picked = created || updated || fallback;
    return picked ? `[${picked}]` : '';
  }
  if (effectiveMode === 'last') {
    const picked = updated || created || fallback;
    return picked ? `[${picked}]` : '';
  }

  // mode === 'range'
  const start = created || updated || fallback;
  const end = updated || created || fallback;
  if (!start) return '';
  if (!end || start === end) return `[${start}]`;

  const [first, second] = start <= end ? [start, end] : [end, start];
  if (first.slice(0, 4) === second.slice(0, 4)) {
    return `[${first}..${second.slice(5)}]`;
  }
  return `[${first}..${second}]`;
}

/**
 * Strip any leading date bracket(s) (`[YYYY-MM-DD]`, `[YYYY-MM-DD..MM-DD]`,
 * `[YYYY-MM-DD..YYYY-MM-DD]`) idempotently while preserving phase prefixes and body.
 */
export function stripDatePrefix(rawTitle) {
  let out = String(rawTitle || '').trim();
  while (LEADING_DATE_BRACKET_RE.test(out)) {
    out = out.replace(LEADING_DATE_BRACKET_RE, '').trim();
  }
  return out;
}

/**
 * Recover the clean `<Base Title>` for a successor thread (e.g. `!fork` rollover
 * or `copy --stamp-source`), stripping any interleaved leading date brackets and
 * `Copy of ` prefixes without stacking.
 */
export function cleanSuccessorTitle(rawTitle) {
  let out = String(rawTitle || '').trim();
  let prev;
  do {
    prev = out;
    out = out.replace(LEADING_DATE_BRACKET_RE, '').trim();
    out = out.replace(LEADING_COPY_OF_RE, '').trim();
  } while (out !== prev);
  return out || String(rawTitle || '').trim();
}

/**
 * Parse leading date bracket and Forkestrator phase prefix from a title.
 */
export function parseTitlePrefixes(rawTitle) {
  const trimmed = String(rawTitle || '').trim();
  const dateMatch = trimmed.match(LEADING_DATE_BRACKET_RE);
  const datePrefix = dateMatch ? dateMatch[0].trim() : '';
  const withoutDate = stripDatePrefix(trimmed);
  const phaseMatch = withoutDate.match(PHASE_PREFIX_RE);
  const phasePrefix = phaseMatch ? phaseMatch[0].trim() : '';
  const baseTitle = phaseMatch ? withoutDate.slice(phaseMatch[0].length).trim() : withoutDate;
  return { datePrefix, phasePrefix, baseTitle };
}

/**
 * Idempotently prefix a retired conversation title with its local date bracket.
 * Preserves any `[PX/N]` phase prefix inside the body (e.g. `[2026-12-21] [P1/4] Task`).
 */
export function formatStampedTitle(rawTitle, { createTime, updateTime, mode = 'range', now = null } = {}) {
  const cleanBody = stripDatePrefix(rawTitle);
  const bracket = formatDateBracket({ createTime, updateTime, mode, now });
  if (!bracket) return cleanBody;
  if (!cleanBody) return bracket;
  return `${bracket} ${cleanBody}`;
}

/**
 * Prefix a Forkestrator phase title with `[P0/N]` / `[Pk/N]` without double-prefixing
 * and ignoring any stale leading date bracket on the input title.
 */
export function formatPhaseTitle({ phase, totalPhases, title, subtitle = '' }) {
  const phaseNum = Math.max(0, Math.trunc(Number(phase) || 0));
  const total = Math.trunc(Number(totalPhases) || 0);
  const prefix = total > 0 ? `[P${phaseNum}/${total}]` : `[P${phaseNum}]`;
  const cleanTitle = stripDatePrefix(title);
  const cleanSub = String(subtitle || '').trim();
  const body = cleanSub ? `${cleanTitle} (${cleanSub})` : cleanTitle;
  if (!body) return prefix;
  if (PHASE_PREFIX_RE.test(body)) return body;
  return `${prefix} ${body}`;
}

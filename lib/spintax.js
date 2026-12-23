/**
 * Spintax & dynamic placeholder engine.
 *
 * Supports:
 * - Nested single-brace spintax: {Halo|Hai|{Permisi|Assalamualaikum}} {kak|teman-teman}!
 * - Dynamic placeholders (double-brace): {{grup}}, {{tanggal}}, {{jam}}, {{acak}}
 */

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

const INDONESIAN_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
  'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des',
];

function randomToken(length = 4, randomFn = Math.random) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(randomFn() * chars.length)];
  }
  return out;
}

function formatDateID(date = new Date()) {
  const day = date.getDate();
  const month = INDONESIAN_MONTHS[date.getMonth()] || '';
  const year = date.getFullYear();
  return `${day} ${month} ${year}`;
}

function formatTimeID(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Protect {{placeholder}} tokens so single-brace spintax parsing does not touch them.
 */
function maskPlaceholders(text) {
  const tokens = [];
  const masked = String(text || '').replace(PLACEHOLDER_REGEX, (match, key) => {
    const idx = tokens.length;
    tokens.push({ raw: match, key: key.toLowerCase() });
    return `\uE000PH_${idx}\uE001`;
  });
  return { masked, tokens };
}

function unmaskPlaceholders(text, tokens, context = {}, randomFn = Math.random) {
  const now = context.now instanceof Date ? context.now : new Date();
  const values = {
    grup: context.groupName || 'Grup Facebook',
    group: context.groupName || 'Grup Facebook',
    tanggal: formatDateID(now),
    date: formatDateID(now),
    jam: formatTimeID(now),
    time: formatTimeID(now),
    acak: randomToken(4, randomFn),
    rand: randomToken(4, randomFn),
  };

  return text.replace(/\uE000PH_(\d+)\uE001/g, (_, idxStr) => {
    const token = tokens[Number(idxStr)];
    if (!token) return '';
    if (Object.prototype.hasOwnProperty.call(values, token.key)) {
      return values[token.key];
    }
    return token.raw;
  });
}

/**
 * Validate spintax braces balance (ignoring {{placeholders}}).
 */
export function validateSpintax(template) {
  const { masked } = maskPlaceholders(template);
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) {
        return {
          valid: false,
          error: `Ada tanda "}" berlebih pada posisi karakter ke-${i + 1}.`,
        };
      }
    }
  }
  if (depth > 0) {
    return {
      valid: false,
      error: `Ada ${depth} tanda "{" yang belum ditutup dengan "}".`,
    };
  }
  return { valid: true, error: null };
}

/**
 * Resolve nested spintax and dynamic placeholders into a single output string.
 */
export function spin(template, context = {}, randomFn = Math.random) {
  if (!template) return '';
  const { masked, tokens } = maskPlaceholders(template);

  let result = masked;
  let guard = 0;
  const innermostRegex = /\{([^{}]+)\}/g;

  while (innermostRegex.test(result) && guard < 100) {
    guard++;
    innermostRegex.lastIndex = 0;
    result = result.replace(innermostRegex, (_, inner) => {
      const options = inner.split('|');
      const choice = options[Math.floor(randomFn() * options.length)];
      return choice;
    });
  }

  // Handle empty braces "{}" gracefully
  result = result.replace(/\{\}/g, '');

  return unmaskPlaceholders(result, tokens, context, randomFn);
}

/**
 * Count approximate total unique combinations produced by spintax blocks.
 * Capped at maxCap to avoid Infinity/overflow on huge templates.
 */
export function countCombinations(template, maxCap = 100000) {
  if (!template) return 0;
  const check = validateSpintax(template);
  if (!check.valid) return 1;

  const { masked } = maskPlaceholders(template);
  let pos = 0;

  function parseSequence(stopAtPipeOrClose) {
    let total = 1;
    while (pos < masked.length) {
      const ch = masked[pos];
      if (stopAtPipeOrClose && (ch === '|' || ch === '}')) {
        break;
      }
      if (ch === '{') {
        pos++; // consume '{'
        const branchTotal = parseGroup();
        total = Math.min(maxCap + 1, total * branchTotal);
      } else {
        pos++;
      }
    }
    return total;
  }

  function parseGroup() {
    let sum = 0;
    while (pos < masked.length) {
      const branchCount = parseSequence(true);
      sum = Math.min(maxCap + 1, sum + branchCount);
      if (masked[pos] === '|') {
        pos++; // next option
      } else if (masked[pos] === '}') {
        pos++; // close group
        break;
      }
    }
    return Math.max(1, sum);
  }

  return parseSequence(false);
}

/**
 * Generate N varied sample previews for UI display.
 */
export function generatePreviews(template, count = 3, context = {}) {
  if (!template || !template.trim()) return [];
  const results = [];
  const seen = new Set();
  const maxAttempts = count * 8;

  for (let i = 0; i < maxAttempts && results.length < count; i++) {
    const sample = spin(template, context);
    if (!seen.has(sample) || i >= maxAttempts - (count - results.length)) {
      seen.add(sample);
      results.push(sample);
    }
  }
  return results;
}

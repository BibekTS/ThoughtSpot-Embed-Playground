#!/usr/bin/env node
/**
 * check-public-docs.mjs — keeps use-cases/ (customer-facing tutorials and kits) free of customer
 * information. ALLOWLIST-based: it doesn't need to know any customer's name.
 *
 * Fails (exit 1) on:
 *   - any link or domain not in ALLOWED_HOSTS (e.g. a customer's site, cluster or Teams link)
 *   - any email not at example.com / .org / .net
 *   - any capitalised word not in use-cases/.allowed-words (a new name must be approved by a person)
 *   - real-looking GUIDs and JWT-like tokens
 *   - kit copies of app scripts that drifted from js/
 *   - optionally, names in a local gitignored `.public-denylist` or the PUBLIC_DENYLIST env var
 * Images can't be scanned: they're listed for manual review.
 *
 * Usage: node scripts/check-public-docs.mjs [dir] [--approve-words]   (default dir: use-cases)
 *   --approve-words  after a person has reviewed the reported words, add them to .allowed-words
 */
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const APPROVE = ARGS.includes('--approve-words');
const ROOT = path.resolve(REPO, ARGS.find((a) => !a.startsWith('--')) || 'use-cases');
const WORDS_FILE = path.join(ROOT, '.allowed-words');

// Hosts a customer-facing doc may mention. A host matches exactly or as a subdomain of an entry
// unless the entry starts with '=' (exact only). Everything else fails.
const ALLOWED_HOSTS = [
  'example.com', 'example.org', 'example.net',
  '=your-instance.thoughtspot.cloud',
  '=thoughtspot.com', '=www.thoughtspot.com', '=developers.thoughtspot.com', '=docs.thoughtspot.com',
  '=github.com',            // links must point under github.com/thoughtspot/ (checked below)
  '=unpkg.com', '=cdn.jsdelivr.net', '=cdnjs.cloudflare.com', '=www.npmjs.com', '=npmjs.com',
];
const hostAllowed = (h) => ALLOWED_HOSTS.some((e) => e.startsWith('=')
  ? h === e.slice(1)
  : h === e || h.endsWith('.' + e));

// Kit files that must stay byte-identical to the app's copy (kit path → app path, repo-relative).
const SYNCED = {
  'use-cases/invoice-pdf/invoice-pdf-2.js': 'js/invoice-pdf-2.js',
};

const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.html', '.css', '.json', '.txt', '.csv', '.svg', '.yml', '.yaml']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

const parseList = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- optional denylist: local file + env, never the repo ----
const deny = [];
const denyFile = path.join(REPO, '.public-denylist');
if (existsSync(denyFile)) deny.push(...parseList(readFileSync(denyFile, 'utf8')));
if (process.env.PUBLIC_DENYLIST) deny.push(...parseList(process.env.PUBLIC_DENYLIST));

// ---- approved words (case-insensitive) ----
const allowedWords = new Set(existsSync(WORDS_FILE) ? parseList(readFileSync(WORDS_FILE, 'utf8')).map((w) => w.toLowerCase()) : []);

// Pattern rules: reported with the matched text (except denylist hits, which stay hidden).
const RULES = [
  ...deny.map((term) => ({ name: 'customer name (denylist)', re: new RegExp(escapeRe(term), 'gi'), hide: true })),
  { name: 'non-example email', re: /\b[A-Z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { name: 'real-looking GUID', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { name: 'JWT/bearer token', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g },
];
const URL_RE = /\bhttps?:\/\/([^/\s)'"`<>\]]+)([^\s)'"`<>\]]*)/gi;
// Bare domains ("acme.com"), not preceded by @ (emails) or / (already caught as a URL host).
const DOMAIN_RE = /(?<![@\w./-])((?:[a-z0-9-]+\.)+(?:com|net|org|io|cloud|co|ai|dev|app|us|uk|ca|de|in|info|biz))\b/gi;
// A capitalised word that isn't part of a longer identifier (getAnswerService, DESCRIPTION_ORDER).
const WORD_RE = /(?<![A-Za-z0-9_$])[A-Z][A-Za-z]{2,}(?![A-Za-z0-9_$])/g;

// PDFs written by these kits keep their text uncompressed: scan only the shown text, i.e. the
// (…) Tj strings, unescaped — not the PDF's own structure keywords.
const pdfText = (raw) => [...raw.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)]
  .map((m) => m[1].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, '$1'))
  .join('\n');

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    if (n === '.DS_Store' || n === '.allowed-words') return [];
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

if (!existsSync(ROOT)) { console.error(`check-public-docs: ${path.relative(REPO, ROOT) || ROOT} not found`); process.exit(1); }

const failures = [];
const review = [];
const newWords = new Map(); // lowercased → { word, where: [] }
const files = walk(ROOT);
for (const f of files) {
  const rel = path.relative(REPO, f);
  const ext = path.extname(f).toLowerCase();
  if (IMAGE_EXT.has(ext)) { review.push(rel); continue; }
  const isPdf = ext === '.pdf';
  if (!TEXT_EXT.has(ext) && !isPdf) { review.push(`${rel} (unscanned file type)`); continue; }
  let text;
  if (isPdf) {
    const raw = readFileSync(f, 'latin1');
    if (/\/FlateDecode/.test(raw)) review.push(`${rel} (compressed PDF: text not scannable)`);
    text = pdfText(raw);
  } else text = readFileSync(f, 'utf8');

  text.split('\n').forEach((line, i) => {
    const at = isPdf ? `${rel} (page text)` : `${rel}:${i + 1}`;
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (m) failures.push(`${at}  ${rule.name}${rule.hide ? '' : `: ${m[0].slice(0, 80)}`}`);
    }
    for (const m of line.matchAll(URL_RE)) {
      const host = m[1].toLowerCase().replace(/:\d+$/, '');
      const ok = hostAllowed(host) && (host !== 'github.com' || /^\/thoughtspot(\/|$)/i.test(m[2]) || m[2] === '');
      if (!ok) failures.push(`${at}  link not on the allowlist: ${m[0].slice(0, 80)}`);
    }
    for (const m of line.matchAll(DOMAIN_RE)) {
      if (!hostAllowed(m[1].toLowerCase())) failures.push(`${at}  domain not on the allowlist: ${m[1]}`);
    }
    for (const m of line.matchAll(WORD_RE)) {
      const k = m[0].toLowerCase();
      if (allowedWords.has(k)) continue;
      if (!newWords.has(k)) newWords.set(k, { word: m[0], where: [] });
      newWords.get(k).where.push(at);
    }
  });
}

// Kit copies must match the app's file, so a fix in js/ reaches what customers get.
for (const [kit, app] of Object.entries(SYNCED)) {
  const k = path.join(REPO, kit), a = path.join(REPO, app);
  if (!k.startsWith(ROOT + path.sep) || !existsSync(k)) continue;
  if (!existsSync(a) || !readFileSync(k).equals(readFileSync(a))) {
    failures.push(`${kit}  out of sync with ${app} — run: cp ${app} ${kit}`);
  }
}

console.log(`check-public-docs: scanned ${files.length} file(s) in ${path.relative(REPO, ROOT)}/`);
console.log(`  approved words: ${allowedWords.size}${deny.length ? ` · denylist: ${deny.length} term(s)` : ''}`);
if (review.length) console.warn(`  ⚠ review by hand (not scannable):\n${review.map((x) => '    - ' + x).join('\n')}`);

if (newWords.size && APPROVE) {
  const header = existsSync(WORDS_FILE)
    ? readFileSync(WORDS_FILE, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('#')).join('\n')
    : '# Capitalised words approved for use-cases/. One per line, case-insensitive.\n' +
      '# Every word here was reviewed by a person and is NOT a customer name. To add new ones, run\n' +
      '#   npm run check:public            (lists unapproved words)\n' +
      '#   npm run check:public -- --approve-words   (after reviewing them)';
  const words = [...new Set([
    ...(existsSync(WORDS_FILE) ? parseList(readFileSync(WORDS_FILE, 'utf8')) : []),
    ...[...newWords.values()].map((w) => w.word),
  ])].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  writeFileSync(WORDS_FILE, `${header}\n${words.join('\n')}\n`);
  console.log(`  ✎ approved ${newWords.size} new word(s) into ${path.relative(REPO, WORDS_FILE)}: ${[...newWords.values()].map((w) => w.word).join(', ')}`);
} else if (newWords.size) {
  failures.push(...[...newWords.values()].map(({ word, where }) =>
    `${where[0]}  unapproved word: ${word}${where.length > 1 ? ` (+${where.length - 1} more)` : ''}`));
}

if (failures.length) {
  console.error(`\n✗ ${failures.length} problem(s):\n${failures.map((x) => '  ' + x).join('\n')}`);
  if (newWords.size && !APPROVE) {
    console.error('\n  Unapproved words: check none is a customer, company, person or product name, then run\n' +
      '    npm run check:public -- --approve-words\n  and commit use-cases/.allowed-words with your change.');
  }
  process.exit(1);
}
console.log('✓ no customer information found');

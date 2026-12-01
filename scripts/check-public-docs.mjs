#!/usr/bin/env node
/**
 * check-public-docs.mjs — keeps use-cases/ (customer-facing tutorials and kits) free of customer
 * information. Fails (exit 1) on denylisted customer names, Teams/Outlook/SharePoint links,
 * non-example emails, real cluster hosts, real-looking GUIDs, JWT-like tokens, and kit copies of
 * app scripts that drifted from js/. Images can't be scanned: they're listed for manual review.
 *
 * Customer names are NEVER stored in the repo. They come from a gitignored `.public-denylist`
 * (one per line, # comments) and/or the PUBLIC_DENYLIST env var (newline-separated; a CI secret).
 *
 * Usage: node scripts/check-public-docs.mjs [dir] [--require-denylist]   (default dir: use-cases)
 *   --require-denylist  fail when no denylist is configured (CI: the PUBLIC_DENYLIST secret)
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const REQUIRE_DENYLIST = ARGS.includes('--require-denylist');
const ROOT = path.resolve(REPO, ARGS.find((a) => !a.startsWith('--')) || 'use-cases');

// Kit files that must stay byte-identical to the app's copy (kit path → app path, repo-relative).
const SYNCED = {
  'use-cases/invoice-pdf/invoice-pdf-2.js': 'js/invoice-pdf-2.js',
};

const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.html', '.css', '.json', '.txt', '.csv', '.svg', '.yml', '.yaml']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// ---- denylist: local file + env, never the repo ----
const parseList = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const deny = [];
const denyFile = path.join(REPO, '.public-denylist');
if (existsSync(denyFile)) deny.push(...parseList(readFileSync(denyFile, 'utf8')));
if (process.env.PUBLIC_DENYLIST) deny.push(...parseList(process.env.PUBLIC_DENYLIST));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RULES = [
  ...deny.map((term) => ({ name: 'customer name (denylist)', re: new RegExp(escapeRe(term), 'gi'), hide: true })),
  { name: 'Teams/Outlook/SharePoint link', re: /\b(?:teams\.microsoft\.com|outlook\.office(?:365)?\.com|[a-z0-9-]+\.sharepoint\.com)\S*/gi },
  { name: 'non-example email', re: /\b[A-Z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { name: 'real cluster host', re: /(?<![a-z0-9.-])(?!your-instance\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.thoughtspot(?:dev|staging)?\.cloud\b/gi },
  { name: 'real-looking GUID', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { name: 'JWT/bearer token', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g },
];

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    if (n === '.DS_Store') return [];
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

if (!existsSync(ROOT)) { console.error(`check-public-docs: ${path.relative(REPO, ROOT) || ROOT} not found`); process.exit(1); }

const failures = [];
const images = [];
const files = walk(ROOT);
for (const f of files) {
  const rel = path.relative(REPO, f);
  const ext = path.extname(f).toLowerCase();
  if (IMAGE_EXT.has(ext)) { images.push(rel); continue; }
  // PDFs written by these kits keep their text uncompressed, so a latin1 read exposes it.
  const isPdf = ext === '.pdf';
  if (!TEXT_EXT.has(ext) && !isPdf) { images.push(`${rel} (unscanned file type)`); continue; }
  const text = readFileSync(f, isPdf ? 'latin1' : 'utf8');
  if (isPdf && /\/FlateDecode/.test(text)) images.push(`${rel} (compressed PDF: text not scannable)`);
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (m) failures.push(`${rel}:${i + 1}  ${rule.name}${rule.hide ? '' : `: ${m[0].slice(0, 80)}`}`);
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
if (!deny.length && REQUIRE_DENYLIST) failures.push('no denylist configured (.public-denylist or PUBLIC_DENYLIST) — customer names cannot be checked');
else if (!deny.length) console.warn('  ⚠ no denylist (.public-denylist or PUBLIC_DENYLIST): customer-name check SKIPPED');
else console.log(`  denylist: ${deny.length} term(s)`);
if (images.length) console.warn(`  ⚠ review by hand (not scannable):\n${images.map((x) => '    - ' + x).join('\n')}`);
if (failures.length) {
  console.error(`\n✗ ${failures.length} problem(s):\n${failures.map((x) => '  ' + x).join('\n')}`);
  process.exit(1);
}
console.log('✓ no customer information found');

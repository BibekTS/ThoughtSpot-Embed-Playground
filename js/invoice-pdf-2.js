/**
 * invoice-pdf-2.js — "Download invoice pdf 2": a ThoughtSpot callback custom action that turns the
 * rows of a viz into a multi-page invoice PDF (one invoice per Invoice Number), entirely in the
 * browser. Self-contained ES module: no dependencies, no CDN, no server.
 *
 * Page layout (ported from a BYOC Muze invoice chart):
 *   - "Invoice to" bill-to block (left) + Invoice Number / Invoice Date / Company Code /
 *     Pay End Date (right)
 *   - Description | Net Amount (USD) line items, then an "Amount Due" total
 *   - Remit-to address (left) and a billing note (right) in the footer
 *   - Long invoices continue onto extra pages; negatives print as ($1,234.56)
 *   - Invoices are sorted by Invoice Date (see SORT_BY_DATE); line items follow
 *     DESCRIPTION_ORDER, then the viz's row order
 *
 * Expected viz columns (matched loosely; any may be absent):
 *   Invoice Number, Day(Invoice Date) | Invoice Order Date, Day(Pay End Date), Company Code,
 *   Company Legal Name | Company Name, Company Address 1, Company Address 234,
 *   Company City, Company State, Company Postal, <Remitter> Address 1..4 (see REMIT_COLUMNS),
 *   Pay Invoice Line Descr, Net Amount (USD)
 *
 * USAGE (Visual Embed SDK 1.25.0+ / ThoughtSpot 9.10.0+). Full guide: README.md in this kit.
 *
 *   import { LiveboardEmbed, EmbedEvent, CustomActionsPosition, CustomActionTarget }
 *     from '@thoughtspot/visual-embed-sdk';
 *   import { exportInvoicesPdf } from './invoice-pdf-2.js';
 *
 *   const ACTION_ID = 'download-invoice-pdf';
 *   const embed = new LiveboardEmbed('#embed', {
 *     liveboardId: '<LIVEBOARD_GUID>',
 *     customActions: [{ id: ACTION_ID, name: 'Download invoice PDF',
 *       position: CustomActionsPosition.MENU, target: CustomActionTarget.LIVEBOARD }],
 *   });
 *   embed.on(EmbedEvent.CustomAction, async (payload) => {
 *     if ((payload?.id ?? payload?.data?.id) !== ACTION_ID) return;
 *     const { invoices, rows, truncated } =
 *       await exportInvoicesPdf(embed, payload, { vizId: '<INVOICE_VIZ_GUID>' });
 *     if (!invoices) alert('No rows to export.');
 *     else if (truncated) alert(`Only the first ${rows} rows were exported; totals are partial.`);
 *   });
 *   embed.render();
 */

/* PAGE OPTIONS. 1in = 72pt in PDF space. */
const PAGE_SIZE = 'letter'; // 'letter' | 'a4'
const PAGE_ORIENTATION = 'portrait'; // 'portrait' | 'landscape'
const PAGE_MARGIN_IN = 0.5; // printable margin, in inches
const FILE_NAME = 'invoices.pdf';
const BILLING_NOTE = '*For billing questions, call your account representative';
// Invoices print in Invoice Date order: 'asc' = oldest first, 'desc' = newest first. Same-date
// invoices fall back to Invoice Number order; invoices with no date print last.
const SORT_BY_DATE = 'asc';
// Footer remit-to address (bottom left), lines 1-4. Put your exact column names here, e.g.
// ['Acme Address 1', 'Acme Address 2', 'Acme Address 3', 'Acme Address 4']. Left empty, the
// module looks for "Remit To Address 1..4", then any non-Company column ending "Address 1..4".
const REMIT_COLUMNS = [];
// Line items print in THIS order within each invoice (matched ignoring case, spaces and
// punctuation). Descriptions not listed follow, in the order the viz returns them.
// Leave the list empty to keep the viz's own row order for every line.
const DESCRIPTION_ORDER = [
  'Service Fee',
  'Retirement Credit',
  'Benefits Fees',
  "Workers' Compensation",
  'Earnings',
  'Sales Tax',
  'Returned Employee Deductions',
  'FUTA Debt',
  'Employer Taxes/Contributions',
];

/* ------------------------------------------------------------
   DATA: paginate answerService, normalize to row objects, and
   capture the column schema (name + type) for column resolution.
------------------------------------------------------------ */

// Upper bound on rows pulled into a single client-side PDF — a guard against a viz with millions
// of rows, not a business rule.
const MAX_PDF_ROWS = 50_000;

// Pull every row from the viz behind the action. Returns { rows, schema, truncated }.
// `truncated` is load-bearing, not diagnostic: this PDF prints an Amount Due per invoice, and a total
// computed over a silently-capped row set is a financial-looking document asserting a number it
// did not compute. Every caller MUST propagate it to the document and to the user.
// answerService.fetchData(offset, size) → { columns, data } (column-oriented `columnDataLite`).
export async function fetchAllRows(answerService, pageSize = 1000) {
  let offset = 0;
  let all = [];
  let schema = null;
  let truncated = false;
  for (;;) {
    const res = await answerService.fetchData(offset, pageSize);
    if (!schema) schema = extractSchema(res);
    const rows = normalizeRows(res);
    all = all.concat(rows);
    // An EMPTY page is end-of-data. Checked on its own because `rows.length < pageSize` cannot
    // catch it if a caller passes a non-positive pageSize — the loop would then re-fetch the same
    // offset forever against a viz that answers past-the-end with `[]`.
    if (rows.length === 0) break;
    if (rows.length < pageSize) break; // last (partial) page
    if (all.length >= MAX_PDF_ROWS) {
      // A runaway viz would otherwise pull the whole table into memory and hang the tab building a
      // PDF nobody can read. Reported through the return value — a console line is not a disclosure.
      truncated = true;
      break;
    }
    offset += pageSize;
  }
  return { rows: all, schema: schema || [], truncated };
}

// Column schema from a fetchData response. Confirmed shape: columns = [{ column: { id, name, type, dataType } }].
function extractSchema(res) {
  return ((res && res.columns) || []).map((c) => {
    const col = c.column || c;
    return { name: col.name || col.id || col.columnId, type: col.type, dataType: col.dataType };
  });
}

function firstArray(candidates) {
  for (const c of candidates) if (Array.isArray(c)) return c;
  return null;
}

// Unwrap a single data cell: primitive, { value }, { v }, or date { epochRange: { startEpoch } }.
function cellValue(v) {
  if (v == null || typeof v !== 'object') return v;
  if ('value' in v) return v.value;
  if ('v' in v) return v.v;
  if (v.epochRange) return v.epochRange.startEpoch ?? v.epochRange.endEpoch ?? '';
  return v;
}

// Turn a fetchData() response into an array of plain objects keyed by column display name.
function normalizeRows(res) {
  if (!res || typeof res !== 'object') return [];

  const cols = res.columns || [];
  const nameByIdx = [];
  const nameById = {};
  cols.forEach((c, i) => {
    const col = c.column || c;
    const cid = col.id || col.columnId || c.id || c.columnId;
    const nm = col.name || c.name;
    nameByIdx[i] = nm || cid || `col${i}`;
    if (cid) nameById[cid] = nm || cid;
  });

  const d = res.data || {};
  const lite = firstArray([
    d.columnDataLite,
    d.data && d.data.columnDataLite,
    Array.isArray(d) && d,
    d.data && Array.isArray(d.data) && d.data,
  ]);

  // A column entry's values may be a real array OR a JSON-stringified array (TS returns e.g.
  // dataValue: "[8.04505969823E7]" for some viz types) — parse both to an array.
  const valuesOf = (c) => {
    const raw = c.dataValue ?? c.values ?? c.data;
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('[') || s.startsWith('{')) {
        try { const p = JSON.parse(s); return Array.isArray(p) ? p : [p]; } catch (_) {}
      }
      return [raw];
    }
    return raw == null ? [] : [raw];
  };
  const looksColumnEntry = (c) => c && typeof c === 'object' && ('columnId' in c || 'dataValue' in c || 'values' in c || 'data' in c);
  const isColumnOriented = Array.isArray(lite) && lite.length > 0 && looksColumnEntry(lite[0]);

  let out = [];
  if (isColumnOriented) {
    const keyOf = (c, idx) => (c.columnId && (nameById[c.columnId] || c.columnId)) || nameByIdx[idx] || `col${idx}`;
    const n = lite.reduce((m, c) => Math.max(m, valuesOf(c).length), 0);
    for (let i = 0; i < n; i++) {
      const row = {};
      lite.forEach((c, idx) => { row[keyOf(c, idx)] = cellValue(valuesOf(c)[i]); });
      out.push(row);
    }
  } else {
    const grid = firstArray([Array.isArray(d) && d, d.dataRows, d.rows, d.data && Array.isArray(d.data) && d.data]);
    if (Array.isArray(grid)) {
      out = grid.map((arr) => {
        const row = {};
        (Array.isArray(arr) ? arr : []).forEach((val, i) => { row[nameByIdx[i] || `col${i}`] = cellValue(val); });
        return row;
      });
    } else {
      // Shape only — never the payload. `d` holds live customer rows; dumping it to the console
      // puts them in anyone's devtools, in screen shares, and in captured browser logs.
      console.warn('[invoice-pdf-2] normalizeRows: unexpected response shape; res.data keys =',
        d && typeof d === 'object' ? Object.keys(d).join(',') : typeof d);
    }
  }

  return out;
}

/* ------------------------------------------------------------
   COLUMN RESOLUTION — live TS column names vary in case /
   punctuation / aggregation prefixes, so resolve fuzzily.
------------------------------------------------------------ */
function pickCol(schemaNames, candidates) {
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const c of candidates) if (schemaNames.includes(c)) return c;          // exact
  for (const c of candidates) {                                               // normalized ==
    const nc = norm(c);
    const hit = schemaNames.find((n) => norm(n) === nc);
    if (hit) return hit;
  }
  for (const c of candidates) {                                               // contains
    const nc = norm(c);
    const hit = schemaNames.find((n) => norm(n).includes(nc) || nc.includes(norm(n)));
    if (hit) return hit;
  }
  return null;
}

const isMeasure = (t) => String(t).toUpperCase() === 'MEASURE';
const isDimension = (t) => { const u = String(t).toUpperCase(); return u === 'ATTRIBUTE' || u === 'DIMENSION'; };

// Currency like "$26,208.34", negatives as "($1,945.66)" (accounting style).
const usdAcct = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', currencySign: 'accounting' });

// Amount cell → number. Accepts numbers and text such as "$1,234.50", "1,234.50", "-12" or the
// accounting form "(1,234.50)". Blank → 0. Anything else → NaN, which the PDF flags on the page
// rather than silently counting as 0 (an understated Amount Due is worse than a visible warning).
function parseAmount(v) {
  if (v === '' || v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  let t = String(v).trim();
  const neg = /^\(.*\)$/.test(t);
  if (neg) t = t.slice(1, -1);
  t = t.replace(/^USD/i, '').replace(/[$,\s]/g, '');
  const n = t === '' ? NaN : Number(t);
  return Number.isFinite(n) ? (neg ? -n : n) : NaN;
}

// Epoch → MM/DD/YYYY in UTC. fetchData returns Day(...) buckets as epoch SECONDS; the chart got
// milliseconds — accept both. Non-numeric values (already-formatted dates) pass through.
function epochToDateString(v) {
  if (v === '' || v == null) return '';
  const n = Number(v);
  if (!isFinite(n) || n === 0) return String(v);
  const ms = Math.abs(n) < 1e11 ? n * 1000 : n;
  return new Date(Math.round(ms / 86400000) * 86400000)
    .toLocaleDateString('en-US', { timeZone: 'UTC', month: '2-digit', day: '2-digit', year: 'numeric' });
}

// Sortable time (ms) for a date cell: epoch seconds/ms or a parseable date string; NaN if absent.
function dateSortKey(v) {
  if (v === '' || v == null) return NaN;
  const n = Number(v);
  if (isFinite(n) && n !== 0) return Math.abs(n) < 1e11 ? n * 1000 : n;
  return Date.parse(String(v));
}

// Column for remit-to address line i (1-4): REMIT_COLUMNS[i-1] if configured, else
// "Remit To Address i", else any column named "<something> Address i" that is not a Company
// address (so "Company Address 1" / "Company Address 234" never land in the footer).
function remitCol(names, i) {
  if (REMIT_COLUMNS[i - 1]) return pickCol(names, [REMIT_COLUMNS[i - 1]]);
  const named = pickCol(names, [`Remit To Address ${i}`, `Remit Address ${i}`]);
  if (named) return named;
  const re = new RegExp(`\\baddress\\s*0?${i}$`, 'i');
  return names.find((n) => re.test(String(n).trim()) && !/^company\b/i.test(String(n).trim())) || null;
}

// Group normalized rows into invoice docs (one per Invoice Number). `truncated` has the same
// contract as fetchAllRows: a capped row set makes every Amount Due partial — say so on the page.
export function groupInvoices(rows, schema = [], { truncated = false } = {}) {
  const names = schema.length ? schema.map((c) => c.name) : Object.keys(rows[0] || {});
  const col = (...c) => pickCol(names, c);

  const C = {
    invNo: col('Invoice Number', 'Invoice No', 'Invoice #'),
    invDate: col('Day(Invoice Date)', 'Invoice Date', 'Day(Invoice Order Date)', 'Invoice Order Date'),
    payEnd: col('Day(Pay End Date)', 'Pay End Date'),
    code: col('Company Code'),
    legal: col('Company Legal Name'),
    name: col('Company Name', 'Customer Name'),
    addr1: col('Company Address 1'),
    addr234: col('Company Address 234', 'Company Address 2'),
    city: col('Company City'),
    state: col('Company State'),
    postal: col('Company Postal', 'Company Zip'),
    remit: [1, 2, 3, 4].map((i) => remitCol(names, i)),
    descr: col('Pay Invoice Line Descr', 'Invoice Line Description', 'Line Description', 'Description'),
    amt: col('Net Amount (USD)', 'Net Amount', 'Amount'),
  };

  // Fallbacks so any viz still renders: group on the first dimension, sum the first measure,
  // describe each line with the remaining dimensions.
  const firstMeasure = (schema.find((c) => isMeasure(c.type)) || {}).name;
  const dims = schema.filter((c) => isDimension(c.type)).map((c) => c.name);
  const GROUP = C.invNo || dims[0] || names[0];
  const AMOUNT = C.amt || firstMeasure || names[names.length - 1];
  const descCols = C.descr ? [C.descr] : dims.filter((d) => d !== GROUP);

  const get = (row, c) => { if (!c) return ''; const v = row[c]; return v == null ? '' : String(v).trim(); };

  // A Map, NOT a plain object: keys are live TS row data, so a value like `__proto__` or
  // `constructor` against `{}` would hit an inherited member or throw.
  const invoices = new Map();
  rows.forEach((r) => {
    const key = get(r, GROUP) || '—';
    if (!invoices.has(key)) {
      const cityLine = [get(r, C.city), get(r, C.state), get(r, C.postal)].filter(Boolean).join(' ');
      invoices.set(key, {
        invoiceNumber: key,
        sortTime: C.invDate ? dateSortKey(r[C.invDate]) : NaN,
        meta: [
          ['Invoice Number', key],
          ...(C.invDate ? [['Invoice Date', epochToDateString(r[C.invDate])]] : []),
          ...(C.code ? [['Company Code', get(r, C.code)]] : []),
          ...(C.payEnd ? [['Pay End Date', epochToDateString(r[C.payEnd])]] : []),
        ],
        billTo: [get(r, C.legal) || get(r, C.name), get(r, C.addr1), get(r, C.addr234), cityLine].filter(Boolean),
        remit: C.remit.map((c) => get(r, c)).filter(Boolean),
        items: [],
      });
    }
    const descr = descCols.map((c) => get(r, c)).filter(Boolean).join(' · ') || 'Line item';
    invoices.get(key).items.push({ descr, amt: r[AMOUNT] });
  });

  // Sort by Invoice Date (SORT_BY_DATE), then Invoice Number (natural: INV-2 before INV-10).
  // Undated invoices go last in either direction.
  const dir = SORT_BY_DATE === 'desc' ? -1 : 1;
  const byDate = (a, b) => {
    const ta = a.sortTime, tb = b.sortTime;
    const na = Number.isNaN(ta), nb = Number.isNaN(tb);
    if (na !== nb) return na ? 1 : -1;
    if (!na && ta !== tb) return (ta - tb) * dir;
    return a.invoiceNumber.localeCompare(b.invoiceNumber, undefined, { numeric: true });
  };

  // Line items: DESCRIPTION_ORDER first, unlisted after. Array sort is stable, so equal ranks keep
  // the viz's row order.
  const normDesc = (d) => String(d).toLowerCase().replace(/[^a-z0-9]/g, '');
  const rankOf = new Map(DESCRIPTION_ORDER.map((d, i) => [normDesc(d), i]));
  const rank = (it) => rankOf.get(normDesc(it.descr)) ?? DESCRIPTION_ORDER.length;

  return [...invoices.values()].sort(byDate).map(({ sortTime, ...inv }) => {
    const badAmounts = inv.items.filter((it) => Number.isNaN(parseAmount(it.amt))).length;
    return {
      ...inv,
      items: inv.items.slice().sort((a, b) => rank(a) - rank(b)),
      amountLabel: C.amt || 'Net Amount (USD)',
      totalLabel: truncated || badAmounts ? 'Amount Due (partial)' : 'Amount Due',
      badAmounts,
      notes: [
        truncated && `INCOMPLETE EXPORT — capped at ${MAX_PDF_ROWS.toLocaleString()} rows; totals cover only the rows listed.`,
        badAmounts && `${badAmounts} line amount(s) are not numbers and are NOT included in the Amount Due.`,
      ].filter(Boolean),
      footerRight: BILLING_NOTE,
    };
  });
}

function buildInvoicePdf(list) {
  const PT = 72;
  const SIZES_PT = { letter: [612, 792], a4: [595.28, 841.89] };
  let [pw, ph] = SIZES_PT[PAGE_SIZE] || SIZES_PT.letter;
  if (PAGE_ORIENTATION === 'landscape') [pw, ph] = [ph, pw];
  const M = PAGE_MARGIN_IN * PT;
  const RX = pw - M;
  const PADX = 10;                 // inner padding of the line-item table (CSS: padding 10px 14px)
  const rowH = 24;
  const tableTop = M + 118;
  const footerReserve = 120;
  const bottomLimit = ph - M - footerReserve;
  const rowsCap = Math.max(1, Math.floor((bottomLimit - (tableTop + 12)) / rowH));

  // Palette from the chart CSS (#111827 / #1f2937 / #374151 / #6b7280 / rules).
  const INK = [0.067, 0.094, 0.153], BODY = [0.122, 0.161, 0.216], SOFT = [0.216, 0.255, 0.318], MUTED = [0.42, 0.447, 0.502];

  const mctx = document.createElement('canvas').getContext('2d');
  const fontCss = (size, w) => `${w === 'b' ? 'bold ' : w === 'i' ? 'italic ' : ''}${size}px Helvetica, Arial, sans-serif`;
  const widthOf = (s, size, w) => { mctx.font = fontCss(size, w); return mctx.measureText(String(s)).width; };
  const WINANSI = { 0x2014: 0x97, 0x2013: 0x96, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2026: 0x85 };
  const enc = (s) => {
    let out = '';
    for (const ch of String(s)) {
      let c = ch.codePointAt(0);
      if (WINANSI[c] != null) c = WINANSI[c];
      if (c > 0xff) c = 0x3f;
      if (c === 0x28 || c === 0x29 || c === 0x5c) out += '\\' + String.fromCharCode(c);
      else if (c < 0x20) out += ' ';
      else if (c > 0x7e) out += '\\' + c.toString(8).padStart(3, '0');
      else out += String.fromCharCode(c);
    }
    return out;
  };
  const fit = (s, maxW, size, w) => {
    s = String(s);
    if (widthOf(s, size, w) <= maxW) return s;
    while (s.length > 1 && widthOf(s + '…', size, w) > maxW) s = s.slice(0, -1);
    return s + '…';
  };
  // Unreadable amounts print as given, so the reader sees exactly what was excluded from the total.
  const money = (v) => { if (v === '' || v == null) return ''; const n = parseAmount(v); return Number.isNaN(n) ? String(v) : usdAcct.format(n); };

  const streams = [];
  list.forEach((inv) => {
    const chunks = [];
    for (let i = 0; i < inv.items.length; i += rowsCap) chunks.push(inv.items.slice(i, i + rowsCap));
    if (!chunks.length) chunks.push([]);

    let total = 0;
    chunks.forEach((chunk, ci) => {
      const isLast = ci === chunks.length - 1;
      const ops = [];
      const text = (x, y, s, size, w, col) => {
        const f = w === 'b' ? 'F2' : w === 'i' ? 'F3' : 'F1';
        const c = col || BODY;
        ops.push(`${c[0]} ${c[1]} ${c[2]} rg BT /${f} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${(ph - y).toFixed(2)} Tm (${enc(s)}) Tj ET`);
      };
      const rtext = (xr, y, s, size, w, col) => text(xr - widthOf(s, size, w), y, s, size, w, col);
      const line = (x1, y1, x2, y2, g, lw) =>
        ops.push(`${g} ${g} ${g} RG ${lw.toFixed(2)} w ${x1.toFixed(2)} ${(ph - y1).toFixed(2)} m ${x2.toFixed(2)} ${(ph - y2).toFixed(2)} l S`);

      // ---- header: "Invoice to" bill-to block (left) ----
      const y = M + 10;
      text(M, y, 'Invoice to', 11, 'b', INK);
      let by = y + 17;
      inv.billTo.forEach((l) => { text(M, by, fit(l, pw / 2 - M, 10, 'n'), 10, 'n'); by += 14; });
      if (ci > 0) text(M, by + 2, '(continued)', 9, 'i', MUTED);

      // ---- header: label | value meta table (right), light divider between the columns ----
      const valW = Math.max(...inv.meta.map(([, v]) => widthOf(v, 10, 'n')), 0);
      const divX = RX - valW - 8;
      let my = y;
      inv.meta.forEach(([l, v]) => {
        text(divX - 8 - widthOf(l, 10, 'n'), my, l, 10, 'n', MUTED);
        text(divX + 8, my, v, 10, 'n');
        my += 15;
      });
      if (inv.meta.length) line(divX, y - 11, divX, my - 11, 0.93, 0.7);

      // ---- line-item table ----
      let ty = tableTop;
      line(M, ty - 16, RX, ty - 16, 0.61, 0.8);
      text(M + PADX, ty, 'Description', 11, 'b', INK);
      rtext(RX - PADX, ty, inv.amountLabel, 11, 'b', INK);
      line(M, ty + 9, RX, ty + 9, 0.61, 0.8);
      const descMaxW = (RX - M) * 0.7 - PADX;
      chunk.forEach((it) => {
        const n = parseAmount(it.amt);
        if (!Number.isNaN(n)) total += n;
        ty += rowH;
        text(M + PADX, ty, fit(it.descr, descMaxW, 10, 'n'), 10, 'n');
        rtext(RX - PADX, ty, money(it.amt), 10, 'n', SOFT);
        line(M, ty + 9, RX, ty + 9, 0.82, 0.6);
      });

      // ---- "Amount Due" total, right-aligned (only on the invoice's last page) ----
      if (isLast) {
        ty += rowH + 4;
        const amt = usdAcct.format(total);
        const amtW = widthOf(amt, 12, 'b');
        rtext(RX - PADX, ty, amt, 12, 'b', INK);
        rtext(RX - PADX - amtW - 20, ty, inv.totalLabel, 12, 'b', INK);
        line(M, ty + 10, RX, ty + 10, 0.61, 0.8);
        inv.notes.forEach((nt, i) => text(M, ty + 28 + i * 13, fit(nt, RX - M, 9, 'b'), 9, 'b', [0.6, 0.1, 0.1]));
      }

      // ---- footer: remit-to (left, first line bold) + billing note (right, italic) ----
      const fy = ph - M - 12 - Math.max(0, inv.remit.length - 1) * 13;
      inv.remit.forEach((l, i) => text(M, fy + i * 13, l, 10, i === 0 ? 'b' : 'n', i === 0 ? INK : BODY));
      rtext(RX, ph - M - 12, inv.footerRight, 9, 'i', MUTED);

      streams.push(ops.join('\n'));
    });
  });

  const n = streams.length;
  const cStart = 6, pStart = cStart + n, last = pStart + n - 1;
  const objs = [];
  objs[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objs[2] = `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${pStart + i} 0 R`).join(' ')}] /Count ${n} >>`;
  objs[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
  objs[4] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`;
  objs[5] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>`;
  for (let i = 0; i < n; i++) {
    objs[cStart + i] = `<< /Length ${streams[i].length} >>\nstream\n${streams[i]}\nendstream`;
    objs[pStart + i] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${cStart + i} 0 R >>`;
  }
  let pdf = '%PDF-1.4\n';
  const off = [];
  for (let i = 1; i <= last; i++) { off[i] = pdf.length; pdf += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = pdf.length;
  pdf += `xref\n0 ${last + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= last; i++) pdf += `${String(off[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${last + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}

// Exported for tests/preview: returns the PDF as a string (ASCII, 1 char = 1 byte).
export { buildInvoicePdf };

// Build the invoice PDF and trigger a Blob download (invoices.pdf).
export function downloadInvoicesPdf(docs) {
  const pdf = buildInvoicePdf(docs);
  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 0xff;
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = FILE_NAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// Get a data session (AnswerService) for the invoice visualization.
//  - vizId given: ONLY that visualization. If it can't be loaded this throws; it never falls back
//    to another tile, because a PDF of the wrong tile is worse than an error.
//  - no vizId: the session the event already carries (viz-level actions), else the first
//    visualization on the Liveboard that returns a session. Fine for a one-viz Liveboard only.
export async function getInvoiceAnswerService(embed, payload, vizId = '') {
  const hasSession = (svc) => !!svc?.getSession?.()?.sessionId;
  if (vizId) {
    const svc = await embed.getAnswerService(vizId);
    if (hasSession(svc)) return svc;
    throw new Error(`Could not load a data session for visualization ${vizId}.`);
  }
  const fromEvent = payload?.answerService || payload?.data?.answerService;
  if (hasSession(fromEvent)) return fromEvent;
  const d = payload?.data ?? payload ?? {};
  const ids = [];
  (d.pinboardDetails?.containers || []).forEach((c) => {
    [c.id, c.refVizId, c.answerId].forEach((x) => { if (x && !ids.includes(x)) ids.push(x); });
  });
  ids.push(undefined); // last resort: let ThoughtSpot pick (works when the Liveboard has one viz)
  for (const id of ids) {
    try {
      const svc = await embed.getAnswerService(id);
      if (hasSession(svc)) return svc;
    } catch (_) { /* try the next one */ }
  }
  throw new Error('No visualization on this Liveboard returned a data session.');
}

// The whole flow from a CustomAction handler: session → rows → invoices → PDF download.
// Returns { invoices, rows, truncated, badAmounts }; invoices === 0 means nothing was downloaded,
// badAmounts > 0 means some line amounts weren't numbers and were left out of Amount Due.
export async function exportInvoicesPdf(embed, payload, { vizId = '' } = {}) {
  const svc = await getInvoiceAnswerService(embed, payload, vizId);
  return downloadInvoicePdf2(svc);
}

// One call when you already hold an AnswerService: fetch every row, group, build, download.
// Returns { invoices, rows, truncated } so the caller can tell the user about a capped export.
export async function downloadInvoicePdf2(answerService) {
  const { rows, schema, truncated } = await fetchAllRows(answerService);
  const docs = groupInvoices(rows, schema, { truncated });
  if (docs.length) downloadInvoicesPdf(docs);
  const badAmounts = docs.reduce((n, d) => n + d.badAmounts, 0);
  return { invoices: docs.length, rows: rows.length, truncated, badAmounts };
}

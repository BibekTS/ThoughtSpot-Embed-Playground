# Download Invoices as a PDF from an Embedded Liveboard

Add a **Download invoice PDF** item to an embedded ThoughtSpot Liveboard. When a user clicks it,
your page reads the rows behind the invoice visualization and downloads a multi-page PDF with
**one invoice per page**: bill-to address, invoice details, line items, an **Amount Due** total
and a remit-to footer.

```
 User clicks "…" → Download invoice PDF          (inside the embedded Liveboard)
        │
        │  EmbedEvent.CustomAction
        ▼
 Your page ── invoice-pdf-2.js ──────────────────────────────────────────────┐
 │  1. Get a data session for the invoice visualization                      │
 │  2. Fetch every row, 1,000 at a time                                      │
 │  3. Group the rows into invoices (one per Invoice Number) and sort them   │
 │  4. Write the PDF                                                         │
 │  5. Download invoices.pdf                                                 │
 └───────────────────────────────────────────────────────────────────────────┘
```

**Design choices**

- **It all runs in the browser.** There's no server code and no PDF service, and the invoice data
  never leaves the user's machine.
- **One file, no dependencies.** `invoice-pdf-2.js` writes the PDF itself using the standard
  Helvetica fonts that every PDF viewer has. There's nothing to install and no CDN.
- **Respects permissions.** Rows are fetched with the signed-in user's own ThoughtSpot session,
  so the PDF contains only data that user can already see. Row-level security applies as usual.

## What's in this kit

| File | What it is |
| --- | --- |
| `invoice-pdf-2.js` | The module. Copy it into your app. |
| `README.md` | This guide. |
| `sample-invoices.pdf` | A two-page example built from sample data. |

## Requirements

- ThoughtSpot Visual Embed SDK (`@thoughtspot/visual-embed-sdk`) **1.25.0 or later**, with a
  `LiveboardEmbed`. ThoughtSpot **9.10.0 or later**. These are the minimum versions for
  `getAnswerService(vizId)`, which the module uses to read the rows.
- A browser that supports ES modules (all current browsers).
- A Liveboard visualization (a table works best) that contains the invoice columns. See
  [Columns](#columns).

---

## Quick start

### 1. Add the file

Copy `invoice-pdf-2.js` into your project, for example `src/lib/invoice-pdf-2.js`. It is a standard
ES module, so it works with `<script type="module">` and with any bundler (Vite, webpack, Next.js
and others).

### 2. Add the menu item and handle the click

```js
import {
  init, AuthType, LiveboardEmbed, EmbedEvent,
  CustomActionsPosition, CustomActionTarget,
} from '@thoughtspot/visual-embed-sdk';
import { exportInvoicesPdf } from './lib/invoice-pdf-2.js';

init({
  thoughtSpotHost: 'https://your-instance.thoughtspot.cloud',
  authType: AuthType.TrustedAuthTokenCookieless,   // keep your existing auth setup
  // ...
});

const PDF_ACTION_ID = 'download-invoice-pdf';       // any id; it just has to match below

const embed = new LiveboardEmbed('#embed', {
  liveboardId: '<your-liveboard-id>',
  customActions: [{
    id: PDF_ACTION_ID,
    name: 'Download invoice PDF',                   // the label users see
    position: CustomActionsPosition.MENU,           // the Liveboard "…" menu
    target: CustomActionTarget.LIVEBOARD,
  }],
});

embed.on(EmbedEvent.CustomAction, async (payload) => {
  const id = payload?.id ?? payload?.data?.id;
  if (id !== PDF_ACTION_ID) return;

  try {
    const { invoices, rows, truncated, badAmounts } = await exportInvoicesPdf(embed, payload, {
      vizId: '<your-invoice-viz-id>',               // see step 3
    });
    if (!invoices) {
      alert('The visualization returned no rows to export.');
    } else if (truncated) {
      alert(`Only the first ${rows.toLocaleString()} rows were exported, so the Amount Due ` +
            'totals are partial. Filter the visualization and try again.');
    } else if (badAmounts) {
      alert(`${badAmounts} line amount(s) were not numbers and are not in the Amount Due. ` +
            'The affected invoices say so on the page.');
    }
  } catch (err) {
    alert(`Could not create the PDF: ${err.message}`);   // replace with your app's notification
  }
});

embed.render();
```

The menu item is added in code, so there's nothing to set up in ThoughtSpot. To show a button in
the Liveboard header instead of a menu item, change `MENU` to `PRIMARY`.

### 3. Point it at the invoice visualization

Set `vizId` to the id of the invoice visualization. To find it, add
`console.log(payload.data.pinboardDetails.containers)` to the click handler once and click the
menu item. Each entry is one visualization on the Liveboard, and its `id` is the visualization id.

With `vizId` set, the module reads **only** that visualization. If it can't load it, the export
fails with an error rather than reading a different tile. If you leave `vizId` out, the module
uses the first visualization that returns data. That's fine on a Liveboard with a single
visualization, but on a Liveboard with several it may export the wrong one.

### 4. Try it

Open the Liveboard and click **"…" → Download invoice PDF**. `invoices.pdf` downloads. Compare it
with `sample-invoices.pdf` in this kit.

---

## How it works, end to end

### Step 1 — The click

`customActions` tells ThoughtSpot to draw your menu item inside the embedded Liveboard. When a
user clicks it, ThoughtSpot sends `EmbedEvent.CustomAction` to your page. The event `payload`
carries the action's `id` and details about the Liveboard (`payload.data.pinboardDetails`). It
does **not** carry the rows.

### Step 2 — A data session for the visualization

`exportInvoicesPdf()` calls `getInvoiceAnswerService(embed, payload, vizId)`, which asks the embed
for that visualization's data session:

```js
const answerService = await embed.getAnswerService(vizId);
```

This is an SDK method. It asks the embedded ThoughtSpot for the visualization's current session
(`HostEvent.GetAnswerSession`) and returns an `AnswerService`, which can fetch the
visualization's data as the signed-in user.

| You pass | The module |
| --- | --- |
| `vizId` | Uses only that visualization. Throws if it doesn't return a session |
| no `vizId`, and the event already has a session (a visualization-level action) | Uses `payload.answerService` |
| no `vizId` otherwise | Tries each visualization on the Liveboard in turn and uses the first that returns a session |

### Step 3 — Fetching every row

`fetchAllRows(answerService)` calls `answerService.fetchData(offset, 1000)` repeatedly until a page
comes back with fewer than 1,000 rows. ThoughtSpot returns the data one column at a time
(`columnDataLite`). The module turns that into one plain object per row, keyed by column name:

```js
{ 'Invoice Number': 'INV-1001', 'Day(Invoice Date)': 1735689600,
  'Pay Invoice Line Descr': 'Service Fee', 'Net Amount (USD)': 150, ... }
```

Dates arrive as epoch seconds. The module stops at **50,000 rows** (`MAX_PDF_ROWS`) so the browser
tab doesn't run out of memory, and reports `truncated: true` if it hits that cap.

### Step 4 — Turning rows into invoices

`groupInvoices(rows, schema)` does the following:

1. **Finds each column by name.** Matching ignores case, spaces and punctuation. See
   [Columns](#columns).
2. **Groups by Invoice Number.** The first row of each invoice supplies the bill-to name and
   address, the dates, the Company Code and the remit-to address.
3. **Adds a line item for every row**: its description and Net Amount.
4. **Sorts the invoices by Invoice Date**, oldest first (`SORT_BY_DATE`). Invoices with the same
   date are sorted by Invoice Number, in natural order (INV-2 before INV-10). Invoices with no
   date go last.
5. **Sorts the line items** into the order set in `DESCRIPTION_ORDER`. Any description not in that
   list follows, in the order the visualization returned it.

### Step 5 — Writing the PDF

`buildInvoicePdf(invoices)` writes the PDF file directly. A PDF page is a list of drawing
commands: "set the font, move to x,y, print this text" and "draw a line from here to there". The
module builds those commands for every page, then wraps them in the standard PDF file structure.

- **Layout.** Each invoice starts on a new page (US Letter, portrait, 0.5-inch margins).
- **Text widths.** Text is measured with an off-screen `<canvas>` using Helvetica, the same font as
  in the PDF. This keeps amounts right-aligned, positions the divider in the details box, and
  shortens long descriptions with "…".
- **Long invoices.** An invoice with more lines than fit on a page continues onto the next page,
  marked "(continued)". The Amount Due prints on its last page and covers every line.
- **Money format.** Amounts use US accounting format: `$26,208.34`, with negatives shown as
  `($1,945.66)`.

### Step 6 — Download

The PDF is turned into a `Blob` and downloaded as `invoices.pdf` through a temporary link. The
call returns `{ invoices, rows, truncated, badAmounts }`, so your handler can tell the user when
nothing was exported or a total is partial.

---

## What the PDF looks like

See `sample-invoices.pdf`. Each page is laid out like this:

```
Invoice to                                    Invoice Number │ INV-1002
Acme Corporation                                Invoice Date │ 02/01/2025
100 Main Street                                 Company Code │ ACM
Suite 200                                       Pay End Date │ 01/31/2025
Springfield IL 62701

──────────────────────────────────────────────────────────────────────
 Description                                       Net Amount (USD)
──────────────────────────────────────────────────────────────────────
 Service Fee                                                 $450.00
 Retirement Credit                                          ($120.00)
 Earnings                                                 $26,208.34
 …
──────────────────────────────────────────────────────────────────────
                                           Amount Due    $30,080.29
──────────────────────────────────────────────────────────────────────



Example Services Inc.
Attn: Accounts Receivable
PO Box 1234                          *For billing questions, call your
Anytown, CA 90000                              account representative
```

Apart from Invoice Number, each row in the details box (top right) appears only when its column exists. Blank address lines are
skipped.

## Columns

Add these columns to the invoice visualization's search. Only columns in the visualization are
returned, so a column that exists in the model but not in the search comes back empty.

| Column | Used for | Also matches |
| --- | --- | --- |
| `Invoice Number` | One invoice per value; details box | `Invoice No`, `Invoice #` |
| `Day(Invoice Date)` | Details box; invoice sort order | `Invoice Date`, `Invoice Order Date` |
| `Day(Pay End Date)` | Details box | `Pay End Date` |
| `Company Code` | Details box | — |
| `Company Legal Name` | Bill-to, line 1 | `Company Name`, `Customer Name` (used if the legal name is blank) |
| `Company Address 1` | Bill-to, line 2 | — |
| `Company Address 234` | Bill-to, line 3 | `Company Address 2` |
| `Company City`, `Company State`, `Company Postal` | Bill-to, last line ("City ST 12345") | `Company Zip` |
| Remit-to `… Address 1` to `… Address 4` | Footer, bottom left (line 1 in bold) | See below |
| `Pay Invoice Line Descr` | Line item description | `Invoice Line Description`, `Line Description`, `Description` |
| `Net Amount (USD)` | Line item amount; summed into Amount Due | `Net Amount`, `Amount` |

**How remit-to columns are found.** In this order:

1. The names you put in `REMIT_COLUMNS`.
2. `Remit To Address 1` to `4`.
3. Any column whose name ends in `Address 1` to `Address 4` and doesn't start with "Company". So
   columns named, for example, `Payroll Provider Address 1` to `4` are picked up automatically.

**Fallbacks.** If there's no Invoice Number column, the module groups by the first attribute in
the visualization. If there's no amount column, it sums the first measure. You still get a PDF,
but add the real columns for production.

## Settings

Change these constants at the top of `invoice-pdf-2.js` (`MAX_PDF_ROWS` is a little further down, in the data section):

| Constant | Default | What it does |
| --- | --- | --- |
| `PAGE_SIZE` | `'letter'` | `'letter'` or `'a4'` |
| `PAGE_ORIENTATION` | `'portrait'` | `'portrait'` or `'landscape'` |
| `PAGE_MARGIN_IN` | `0.5` | Page margin, in inches |
| `FILE_NAME` | `'invoices.pdf'` | Name of the downloaded file |
| `BILLING_NOTE` | `'*For billing questions, call your account representative'` | Footer text, bottom right |
| `SORT_BY_DATE` | `'asc'` | `'asc'` for oldest invoice first, `'desc'` for newest first |
| `REMIT_COLUMNS` | `[]` | Exact remit-to column names, lines 1–4, e.g. `['Payroll Provider Address 1', …]`. Leave empty to find them automatically |
| `DESCRIPTION_ORDER` | 9 payroll line types | The order of line items within each invoice. Leave empty to keep the visualization's row order |
| `MAX_PDF_ROWS` | `50000` | Row cap. Past it, the export stops and is marked partial |

## Functions the module exports

`exportInvoicesPdf` covers the whole flow. The other functions let you run single steps, for
example to build a CSV from the same rows or upload the PDF instead of downloading it.

| Function | Returns / does |
| --- | --- |
| `exportInvoicesPdf(embed, payload, { vizId })` | Steps 2–6. Returns `{ invoices, rows, truncated, badAmounts }` |
| `getInvoiceAnswerService(embed, payload, vizId)` | Step 2. Returns an `AnswerService` |
| `downloadInvoicePdf2(answerService)` | Steps 3–6, when you already have an `AnswerService` |
| `fetchAllRows(answerService, pageSize = 1000)` | Step 3. Returns `{ rows, schema, truncated }` |
| `groupInvoices(rows, schema, { truncated })` | Step 4. Returns the invoice objects, which you can change before printing |
| `buildInvoicePdf(invoices)` | Step 5. Returns the PDF as a binary string |
| `downloadInvoicesPdf(invoices)` | Step 6. Downloads the PDF |

## Limits

| Situation | What happens |
| --- | --- |
| `vizId` is wrong or the visualization can't be loaded | Throws `Could not load a data session for visualization <id>.` |
| No `vizId`, and no visualization returns a session | Throws `No visualization on this Liveboard returned a data session.` |
| The visualization has no rows | Nothing downloads; returns `invoices: 0` |
| A line amount isn't a number | Text amounts such as `$1,234.50`, `1,234.50` and `(1,234.50)` are read correctly. Anything else (for example `N/A`) prints as given, is **left out** of the total, and the total reads **"Amount Due (partial)"** with a note saying how many lines were excluded. The call returns `badAmounts` > 0. Tell the user |
| More than 50,000 rows | The PDF is still created, but each total reads **"Amount Due (partial)"** with an **INCOMPLETE EXPORT** note, and the call returns `truncated: true`. Tell the user |
| Characters outside Western European text (for example Chinese, Arabic, emoji, or the € sign) | Print as `?`, because the standard PDF fonts can't show them |
| Logos or images | Not supported by the built-in writer. To add them, keep steps 1–4 and draw the PDF with a library such as jsPDF |

A capped export is reported on purpose: an invoice with a silently understated Amount Due is worse
than no invoice.

## Troubleshooting

| Problem | Check |
| --- | --- |
| Clicking the menu item does nothing | The `id` in `customActions` must match the id the handler checks |
| The PDF shows the wrong data | Set `vizId` to the invoice visualization's id, not the Liveboard's id |
| The footer at bottom left is blank | The remit-to address columns must be in the visualization's search. If their names don't end in "Address 1" to "Address 4", list them in `REMIT_COLUMNS` |
| A bill-to or details-box field is blank | That column is missing from the visualization, or is blank on the invoice's first row |
| Dates are missing or look wrong | Use a date column bucketed by day, e.g. `Day(Invoice Date)`. Dates print as MM/DD/YYYY in UTC |
| Line items are in the wrong order | Update `DESCRIPTION_ORDER` to match your exact descriptions. Case and punctuation don't matter |
| Totals look low | Check whether the call returned `truncated: true`, and filter the visualization down |

## Before go-live

- Click the menu item on the real Liveboard, then check that the PDF's invoice count and each
  Amount Due match ThoughtSpot.
- Apply a Liveboard filter, export again, and confirm the PDF reflects the filtered data.
- Sign in as a user with restricted data access and confirm their PDF shows only their invoices.
- Export the largest invoice set users are likely to need, and check the time it takes.

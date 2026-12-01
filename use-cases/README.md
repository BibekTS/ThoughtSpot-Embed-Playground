# Use cases

Step-by-step tutorials and ready-to-use kits for ThoughtSpot Embedded. Each folder solves one
problem end to end: what it does, the code, how it works, and how to test it before go-live.

Everything in this folder can be shared with any customer as-is.

| Use case | What it does |
| --- | --- |
| [invoice-pdf](invoice-pdf/) | Adds a **Download invoice PDF** item to an embedded Liveboard. Clicking it turns a visualization's rows into a multi-page PDF, one invoice per page, entirely in the browser. |

## Rules for this folder

This folder is public. Anything added here must be safe to send to **any** customer.

1. **No customer information.** That means no customer or company names, logos, screenshots of
   customer data, cluster URLs, object ids (GUIDs), user names, emails, tokens, or links to
   meetings, chats or tickets.
2. **Sample data only.** Use made-up names such as Acme Corporation, Globex LLC and Example
   Services Inc., `example.com` email addresses, and placeholders such as `<your-liveboard-id>`
   and `https://your-instance.thoughtspot.cloud`.
3. **Generic column names.** If a customer's model uses its own name in a column (for example,
   `<Company> Address 1`), document the column generically and make the code find it by pattern
   or by setting.
4. **One folder per use case**, with a `README.md`, the code, and a sample output made from
   sample data.
5. **Run the check before every commit:**

   ```bash
   npm run check:public
   ```

## The check

`npm run check:public` runs `scripts/check-public-docs.mjs` over this folder. It fails on:

| Check | Catches |
| --- | --- |
| Denylist | Customer names listed in your local `.public-denylist` file (never committed) or in the `PUBLIC_DENYLIST` environment variable |
| Links | Microsoft Teams, Outlook and SharePoint links |
| Emails | Any address not at `example.com`, `example.org` or `example.net` |
| Cluster hosts | Any `*.thoughtspot.cloud` or `*.thoughtspotdev.cloud` host except `your-instance` |
| Object ids | Any real-looking GUID. Use placeholders instead |
| Tokens | Anything that looks like a JWT or bearer token |
| Copies in sync | A kit's copy of a script that has drifted from the app's version in `js/` |

Images (PNG, JPG, GIF, WebP) can't be scanned, so the check lists them for a manual review.

### Setting up the denylist

Customer names must never be written into the repository, including in the check itself. Keep
them in a local file instead:

```bash
# .public-denylist — one name per line, case-insensitive. Lines starting with # are ignored.
# This file is gitignored; it never leaves your machine.
Some Customer Inc
somecustomer
```

On a CI server, put the same list in a `PUBLIC_DENYLIST` secret, one name per line. If neither is
set, the check still runs the other rules and warns that the customer-name check was skipped.

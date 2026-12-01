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

`npm run check:public` runs `scripts/check-public-docs.mjs` over this folder. It works from an
**allowlist**: rather than looking for known customer names, it lets through only what has been
approved and fails on everything else. It needs no list of customers, so it also catches a customer
nobody thought to list.

| Check | Passes | Fails on |
| --- | --- | --- |
| Words | Capitalised words in `use-cases/.allowed-words` | Any other capitalised word, for example a company or person name |
| Links and domains | `example.com`, `your-instance.thoughtspot.cloud`, ThoughtSpot's public sites, `github.com/thoughtspot/…`, the SDK CDNs | Any other host, for example a customer's site, cluster or a Teams link |
| Emails | Addresses at `example.com`, `example.org` or `example.net` | Any other address |
| Object ids | Placeholders such as `<your-liveboard-id>` | Any real-looking GUID |
| Tokens | — | Anything that looks like a JWT or bearer token |
| Copies in sync | A kit script identical to the app's version in `js/` | A copy that has drifted |

Text inside PDFs is checked too. Images (PNG, JPG, GIF, WebP) can't be scanned, so the check
lists them for a manual review.

### Adding a new tutorial

New pages bring new words, so the first run fails and lists them:

```
use-cases/my-tutorial/README.md:12  unapproved word: Waterfall
```

1. Read the list. Make sure none is a customer, company, person or product name that shouldn't be
   public. If one is, replace it with sample data (Acme, Globex, Example Services).
2. Approve the rest:

   ```bash
   npm run check:public -- --approve-words
   ```

3. Commit `use-cases/.allowed-words` with your change. The new words show up in the pull request,
   so the reviewer can check them too.

To allow a new link host, add it to `ALLOWED_HOSTS` at the top of
`scripts/check-public-docs.mjs`.

### Optional: a local list of customer names

As an extra safety net, you can keep customer names in a `.public-denylist` file in the
repository root, one per line. The file is gitignored and never leaves your machine. The check
then also fails on those names wherever they appear, including in lower case and in the middle of
words. CI doesn't need it.

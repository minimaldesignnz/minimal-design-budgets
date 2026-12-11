# Minimal Design — Project budgets

Project budget tracker for Minimal Design Limited, fed from Xero Projects. Hosted on Netlify.

- `public/index.html` — the app (sign-in, budget burn, ready to invoice, project table, project panel)
- `netlify/functions/api.mts` — API: sign-in, data, edits, Xero connect/callback, sync, invoices
- `netlify/functions/scheduled-sync.mts` — pulls Xero Projects every 4 hours
- `netlify/lib/` — Xero client, storage (Netlify Blobs), auth, initial data

Environment variables (Netlify → Project configuration → Environment variables):
`APP_PASSWORD`, `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET`.
Xero app redirect URI: `https://minimal-design-budgets.netlify.app/api/xero/callback`

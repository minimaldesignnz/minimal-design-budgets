# Working rules for this repository

- **Never push to `main` directly.** Every production deploy costs 15 Netlify credits (free plan: 300/month; the site pauses if they run out).
- Push all changes to the **`dev`** branch only.
- Keep one open pull request **`dev` → `main`**; Netlify builds a free Deploy Preview for it at
  `https://deploy-preview-<PR number>--minimal-design-budgets.netlify.app`.
- After **every** change, give the user the preview link.
- Merge the pull request into `main` (publish to the live site) **only when the user explicitly says to publish**.
- The preview shares the live data store (Netlify Blobs) and Xero connection: edits and syncs made there are real.

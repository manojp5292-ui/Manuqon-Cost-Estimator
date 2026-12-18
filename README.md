# Manuqon website – v2 (own backend, no Supabase)

Static website + a small Cloudflare Worker for accounts. Everything runs on Cloudflare's free plan; no third-party service and no npm packages are needed at run time.

```
public/            the website (index, calculator, privacy, terms, CAD reader, security headers)
src/worker.js      the backend: sign-up / sign-in, saved estimates, saved masters, account deletion
schema.sql         the database tables (Cloudflare D1)
wrangler.toml      deployment settings
```

## Deploy (about 5 minutes, one time)

Install Node.js (the LTS version from nodejs.org) if you do not have it, unzip this folder, then:

- **Windows:** double-click `deploy.bat`.
- **Any system:** open a terminal in this folder and run `npm install`, then `npx wrangler login`, then `npx wrangler deploy`.

The first deploy creates the database for you (Wrangler 4.45 or newer) and the tables are created automatically on the first visit. It prints your site address (ends with workers.dev). The worker is named `manuqon-costing-tools`, so it replaces the site now live at that address.

Do not use the dashboard's "upload files" option: it cannot create the Worker and database this site needs.

To use your own domain, add it under Workers & Pages → your worker → Settings → Domains.

To test on your own computer first: `npx wrangler dev`.

## Before you tell people about it

1. Open `public/privacy.html` and `public/terms.html` and replace the yellow `[…]` placeholders (your name or business, support email, city). Have them checked by a lawyer.
2. The calculator's machine, resin, labour and cycle data are illustrative. Replace them with figures you can defend, or keep the "indicative estimate" wording.
3. Check you are free to publish this method (employer IP).

## How accounts work

- Email + password. Passwords are stored as salted PBKDF2-SHA256 hashes; sessions use a random token in an HttpOnly cookie.
- No email service is used. At sign-up each user gets a one-time **recovery code**, which is the only way to reset a forgotten password. If you later want email reset, add an email provider (Resend, Brevo etc. have free tiers).
- Sign-in, sign-up and reset are rate-limited. A signed-in user can export all their data and delete their account.
- Saved estimates can be reopened and edited. Machine/material/rejection/cycle masters follow the account across devices.

## Paid features later

`users.plan` already exists ('free' or 'pro', with `plan_until`). When you add payments:
1. Start with a Razorpay Payment Link and switch a user on by hand:
   `npx wrangler d1 execute manuqon-db --remote --command "UPDATE users SET plan='pro', plan_until=strftime('%s','now','+365 days') WHERE email='someone@example.com'"`
2. Once you have a few buyers, add a Razorpay webhook route in `src/worker.js` that does the same update automatically.
3. Enforce limits in the Worker (for example, free users can save 10 estimates) because anything done only in the browser can be bypassed.

## Cycle-time model (v0.8)

The injection cycle-time engine was rewritten: cooling now follows the thickest-section shape (slab, square boss, round boss) with a centre or mean ejection-temperature criterion, slow fill of thick sections is set by melt-front speed × flow cross-section, and multi-injection uses overlapped stages. The parameters live in the Machine & rejection masters tab and are placeholders until you calibrate them against plant cycle times.

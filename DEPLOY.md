# WheelApp SMS server (Message Central) — deploy and diagnose

## Why a NEW Render service (recommended)
`wheel-push-5.onrender.com` answers "Wheel server is running": that is your push-notification program, not this one.
Put this folder on its own service so push notifications are never touched.

## 1. Create the service (Render dashboard)
New > Web Service > connect a repo/folder that contains THIS folder's files (server.js, package.json).
Runtime Node · Build `npm install` · Start `npm start`. Name it e.g. `wheel-sms`.

## 2. Environment variables (Render > service > Environment). Secrets live ONLY here.
| name | value |
|---|---|
| MC_CUSTOMER_ID | from your Message Central dashboard, looks like `C-XXXXXXXXXXXXXXXX` |
| MC_PASSWORD | your Message Central PASSWORD in plain text (the server encodes it). If you only have the already-encoded key, put it in MC_KEY_BASE64 instead. |
| MC_EMAIL | the email on your Message Central account |
| MC_AUTH_COUNTRY | the country of that account, e.g. `234` |
| SERVER_SECRET | any long random string (e.g. `openssl rand -hex 32`) |
| ALLOWED_ORIGINS | `*`, or your site's exact origins comma-separated: `https://yourapp.vercel.app,https://yourdomain.com` (no trailing slash). Vercel preview deployments have their own addresses. |
| DIAG_KEY | any random string; enables the private `/diag` check below (optional) |
| HIDE_PROVIDER_DETAILS | `1` to stop showing Message Central's error code to end users (optional, later) |

## 3. Prove it, without sending any SMS
`node check-remote.js https://YOUR-NEW-SERVICE.onrender.com https://yourapp.vercel.app --diag-key YOUR_DIAG_KEY`
It prints what each URL really returned. `FAIL ... Message Central login` shows Message Central's own HTTP status and message.

## 4. Point the app at it and redeploy the website
index.html line 109: `window.WHEEL_SMS_API_URL = "https://YOUR-NEW-SERVICE.onrender.com";`  — then redeploy on Vercel (the old page is cached otherwise).

## 5. Reading failures
The app now shows the server's real reason. Render > Logs has one JSON line per event (phones masked, no secrets):
| log / message | meaning |
|---|---|
| `mc_token_failed httpStatus 401` "Invalid credentials" | wrong MC_CUSTOMER_ID / password / MC_EMAIL / MC_AUTH_COUNTRY |
| `[Message Central 511 …]` | country code refused for your account |
| `[Message Central 505/…]` | provider's own reason is printed in the brackets (blacklist, balance, route not approved…) |
| "has no /sms/send route" | the URL is not this server |
| "No connection … CORS" | ALLOWED_ORIGINS does not include the site's origin |

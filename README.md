# WheelApp: one flat package (no folders)

Files
- index.html     the app
- sw.js          message and call alerts, offline copy
- 404.html, _redirects   keep the private files below hidden on your website
- server.js, package.json   the Wheel server on Render: alerts + SMS codes (Termii)
- env.example.txt   the list of Render settings (no real secrets in it)
- render-keys.txt   PRIVATE keys for Render

## 1. Website (Netlify)
1. app.netlify.com/drop: drag this ZIP on it, then click Claim this site and sign in.
2. Open yourlink.netlify.app/render-keys.txt. It must say "Page not found". If it shows the keys, delete the site at once.
3. Copy your link (no slash at the end).

## 2. Google sign-in
Google Cloud > Google Auth Platform > Clients > WheelApp web: add your link under Authorized JavaScript origins, Save, wait 5 minutes. Audience > Publish app. Never share the Client secret.

## 3. Email codes for new sign-ups (EmailJS)
emailjs.com: add a Gmail service and a template (To = {{to_email}}, subject "Your WheelApp code: {{code}}", body "Your WheelApp code is {{code}}"). Put the Service ID, Template ID and Public Key into the line starting window.WHEEL_EMAILJS in index.html.

## 4. Alerts and SMS codes (Render)
Put server.js and package.json (NOT render-keys.txt) in a GitHub repository, make a Render Web Service (Build: npm install, Start: npm start). In Environment add VAPID_PUBLIC and VAPID_PRIVATE from render-keys.txt, and ORIGIN = your Netlify link. Free Render servers sleep, so the first alert can be late.

## 5. Text-message codes (Termii)
1. termii.com: create an account, add credit to the wallet, and under Sender ID get one approved (N-Alert is Termii's default for the DND route). Copy your API key from the dashboard.
2. Render > your server > Environment, add:
   TERMII_API_KEY      your Termii API key (never put it anywhere else)
   TERMII_SENDER_ID    the approved sender ID (default N-Alert)
   TERMII_CHANNEL      dnd (default, reaches every number) or generic
   OTP_SIGNING_SECRET  any long random text (40+ characters)
   ORIGIN              your website link, no slash at the end
   FIREBASE_DB_URL     https://wheelappg-default-rtdb.firebaseio.com (turns on the already-registered check)
   TERMII_BASE_URL    https://v4.api.termii.com (the default; only change it if your Termii dashboard shows another address)
   Optional: ALLOWED_COUNTRY_CODES (default 234), DAILY_SMS_CAP (default 300), OTP_MINUTES (default 10).
   WheelApp deployment update
4. Save. Render redeploys. Open https://YOUR-SERVER.onrender.com/health. It must show "sms":true.
5. In index.html set window.WHEEL_SMS_API_URL to your Render address. That turns test mode off by itself.

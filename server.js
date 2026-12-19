// Wheel server: (1) message and call alerts, (2) SMS sign-up codes through Message Central VerifyNow.
// Every secret comes from Render's Environment, never from this file and never from index.html.
const http = require("http"), fs = require("fs"), webpush = require("web-push");
const {
  VAPID_PUBLIC, VAPID_PRIVATE, ORIGIN = "*", PORT = 3000,
  ALLOWED_COUNTRY_CODES = "234",          // countries that may receive codes, e.g. "234,1,44". Nigeria only by default (stops SMS pumping fraud).
  DAILY_SMS_CAP = "300"                   // hard stop on codes sent per day, so a bot can never run down your Message Central credits
} = process.env;

// ---------- push alerts (unchanged) ----------
if (VAPID_PUBLIC && VAPID_PRIVATE) webpush.setVapidDetails("mailto:admin@wheelapp.app", VAPID_PUBLIC, VAPID_PRIVATE);
else console.warn("VAPID_PUBLIC / VAPID_PRIVATE not set: push alerts are off.");
let subs = {}; try { subs = JSON.parse(fs.readFileSync("subs.json")); } catch (e) {}
const save = () => fs.writeFile("subs.json", JSON.stringify(subs), () => {});
const ringing = {}, hits = {};
setInterval(() => { for (const k in hits) delete hits[k]; }, 60000);

async function push(phone, data) {
  for (const s of subs[phone] || []) {
    try { await webpush.sendNotification(s, JSON.stringify(data), { urgency: "high", TTL: data.type === "message" ? 86400 : 30 }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) { subs[phone] = subs[phone].filter(x => x !== s); save(); } }
  }
}
function stopRing(phone) { clearInterval(ringing[phone]); delete ringing[phone]; }

// ---------- Message Central VerifyNow SMS OTP ----------
// The credentials live only in Render's Environment (MC_CUSTOMER_ID, MC_PASSWORD). They and the auth token are never sent to the browser and never logged.
const crypto = require("crypto");
const MC_BASE_URL = (process.env.MC_BASE_URL || "https://cpaas.messagecentral.com").replace(/\/+$/, "");
const MC_CUSTOMER_ID = process.env.MC_CUSTOMER_ID || "";   // "customerId" in the VerifyNow token API
const MC_PASSWORD = process.env.MC_PASSWORD || "";         // your Message Central password; this server Base64-encodes it into the "key" field
const MC_EMAIL = process.env.MC_EMAIL || "";               // optional ("email" in the token API)
const SMS_ON = !!(MC_CUSTOMER_ID && MC_PASSWORD);
const OTP_MINUTES = Math.min(60, Math.max(1, parseInt(process.env.OTP_MINUTES, 10) || 10));   // how long this server accepts a code (Message Central also enforces its own expiry)
const OTP_LENGTH = 6;                                      // otpLength: 4 to 8 allowed by Message Central; the app expects 6
const PIN_ATTEMPTS = 5;
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "").replace(/\/+$/, "");                                // e.g. https://wheelappg-default-rtdb.firebaseio.com  (turns on the duplicate-number check)
let SECRET = process.env.OTP_SIGNING_SECRET || "";
if (!SMS_ON) console.warn("MC_CUSTOMER_ID / MC_PASSWORD not set: SMS codes are off.");
if (!SECRET) { SECRET = crypto.randomBytes(32).toString("hex"); console.warn("OTP_SIGNING_SECRET not set: codes still work, but a restart cancels codes that were just sent."); }

const COUNTRIES = ALLOWED_COUNTRY_CODES.split(",").map(s => s.replace(/\D/g, "")).filter(Boolean).sort((a, b) => b.length - a.length);

// Turns "+234 0803 123 4567", "08031234567" or "2348031234567" into "+2348031234567", or null if it cannot be a real number.
function toE164(input) {
  const raw = String(input || "").trim(); if (raw.length > 25) return null;
  let d = raw.replace(/\D/g, ""); if (!d) return null;
  if (!raw.startsWith("+") && /^0\d{10}$/.test(d) && COUNTRIES.includes("234")) d = "234" + d.slice(1);   // local Nigerian format 080...
  const cc = COUNTRIES.find(c => d.startsWith(c)); if (!cc) return null;
  const national = d.slice(cc.length).replace(/^0+/, "");                                                 // "+234 0803..." -> "+234 803..."
  if (cc === "234" && !/^[789]\d{9}$/.test(national)) return null;                                        // Nigerian mobile: 10 digits starting 7, 8 or 9
  if (national.length < 6 || cc.length + national.length > 15) return null;
  return "+" + cc + national;
}
// "+2348031234567" -> { cc: "234", national: "8031234567" } (Message Central wants them as separate fields)
function splitE164(e164) { const d = e164.slice(1), cc = COUNTRIES.find(c => d.startsWith(c)); return { cc, national: d.slice(cc.length) }; }

// A ticket ties one Message Central verificationId to one phone number until it expires. The browser only carries it back; it cannot change it.
const sign = (p) => crypto.createHmac("sha256", SECRET).update(p).digest("base64url");
const makeTicket = (phone, verificationId) => { const p = Buffer.from(JSON.stringify({ p: phone, i: String(verificationId), e: Date.now() + OTP_MINUTES * 60000 })).toString("base64url"); return p + "." + sign(p); };
function readTicket(t) {
  const [p, sig] = String(t || "").split("."); if (!p || !sig) return null;
  const good = sign(p); if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const o = JSON.parse(Buffer.from(p, "base64url").toString()); return o.e > Date.now() && o.p && o.i ? o : null; } catch (e) { return null; }
}

// One HTTP call to Message Central. Parameters go in the query string, exactly as in the VerifyNow guide's cURL examples.
async function mcCall(method, path, query, authToken) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 12000);
  try {
    const qs = new URLSearchParams(query).toString();
    const r = await fetch(MC_BASE_URL + path + (qs ? "?" + qs : ""), { method, headers: Object.assign({ accept: "*/*" }, authToken ? { authToken } : {}), signal: c.signal });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j: j && typeof j === "object" ? j : {} };
  } finally { clearTimeout(t); }
}
// The numeric code Message Central reports (200, 702, 705...). Looks in data.responseCode, then responseCode, then the HTTP status.
function mcCode(r) {
  const c = [r.j.data && r.j.data.responseCode, r.j.responseCode].map(x => (x === undefined || x === null ? "" : String(x))).filter(Boolean);
  return c.find(x => x !== "200") || (r.ok ? "200" : String(r.status));
}

// Authentication token: requested on the server only, cached until shortly before it expires, and renewed once if Message Central rejects it.
let tokenCache = { value: "", exp: 0 }, tokenPending = null;
const jwtExp = (t) => { try { return JSON.parse(Buffer.from(String(t).split(".")[1], "base64url").toString()).exp * 1000 || 0; } catch (e) { return 0; } };
function getToken(force) {
  if (!force && tokenCache.value && Date.now() < tokenCache.exp) return Promise.resolve(tokenCache.value);
  if (tokenPending) return tokenPending;
  tokenPending = (async () => {
    const q = { customerId: MC_CUSTOMER_ID, key: Buffer.from(MC_PASSWORD).toString("base64"), scope: "NEW" };
    if (COUNTRIES.length === 1) q.country = COUNTRIES[0];
    if (MC_EMAIL) q.email = MC_EMAIL;
    let r = await mcCall("GET", "/auth/v1/authentication/token", q);
    if (r.status === 405) r = await mcCall("POST", "/auth/v1/authentication/token", q);
    // The guide does not show the token response, so the usual field names are accepted.
    const d = r.j.data || {}, tok = r.j.token || r.j.authToken || d.token || d.authToken;
    if (!r.ok || !tok) { const e = new Error("token"); e.mcStatus = r.status; e.mcCode = mcCode(r); throw e; }
    const ex = jwtExp(tok);
    tokenCache = { value: String(tok), exp: ex > Date.now() + 120000 ? ex - 60000 : Date.now() + 30 * MIN };
    return tokenCache.value;
  })();
  const clear = () => { tokenPending = null; };
  tokenPending.then(clear, clear);
  return tokenPending;
}
async function mcAuthed(method, path, query) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await getToken(attempt > 0);
    let r = await mcCall(method, path, query, tok);
    if (r.status === 405) r = await mcCall(method === "GET" ? "POST" : "GET", path, query, tok);
    if (r.status === 401 || r.status === 403) { tokenCache = { value: "", exp: 0 }; continue; }
    return r;
  }
  return { ok: false, status: 401, j: {} };
}

// Rate limiting (in memory; fine for one Render instance. A restart clears it).
const stamps = new Map(), usedPins = new Map();
const recent = (key, ms) => { const now = Date.now(), a = (stamps.get(key) || []).filter(t => now - t < ms); stamps.set(key, a); return a; };
const add = (key) => { const a = stamps.get(key) || []; a.push(Date.now()); stamps.set(key, a); };
const wait = (key, ms, max) => { const a = recent(key, ms); return a.length >= max ? Math.max(1, Math.ceil((a[0] + ms - Date.now()) / 1000)) : 0; };   // seconds to wait, 0 = allowed
setInterval(() => { const now = Date.now(); for (const [k, a] of stamps) if (!a.length || now - a[a.length - 1] > 86400000) stamps.delete(k); for (const [k, e] of usedPins) if (e < now) usedPins.delete(k); }, 600000);
let dayKey = "", dayCount = 0;
const MIN = 60000, HOUR = 3600000, DAY = 86400000;

const reply = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
const limited = (res, secs, msg) => { res.setHeader("Retry-After", secs); reply(res, 429, { ok: false, error: msg + " Try again in " + (secs > 90 ? Math.ceil(secs / 60) + " minutes." : secs + " seconds."), retryAfter: secs }); };

async function alreadyRegistered(e164) {   // true = a WheelApp account already uses this number
  if (!FIREBASE_DB_URL) return false;
  try { const r = await fetch(FIREBASE_DB_URL + "/users/" + e164.slice(1) + ".json?shallow=true", { signal: AbortSignal.timeout(6000) }); return r.ok && (await r.json()) !== null; }
  catch (e) { console.error("Duplicate check skipped (Firebase unreachable)."); return false; }
}

async function smsSend(d, ip, res) {
  if (!SMS_ON) return reply(res, 503, { ok: false, error: "Text-message codes are not available right now." });
  const to = toE164(d && d.phone);
  if (!to) return reply(res, 400, { ok: false, error: "This phone number is not valid. Check the country and the number." });
  if (d.purpose === "register" && await alreadyRegistered(to)) return reply(res, 409, { ok: false, error: "This phone number is already registered. Please sign in instead." });
  let w;
  if ((w = wait("ls:" + to, MIN, 1))) return limited(res, w, "A code was just sent.");            // 1 code a minute per number (matches the app's resend countdown)
  if ((w = wait("lh:" + to, HOUR, 5))) return limited(res, w, "Too many codes for this number.");  // 5 an hour per number
  if ((w = wait("ld:" + to, DAY, 10))) return limited(res, w, "Too many codes for this number today.");
  if ((w = wait("ih:" + ip, HOUR, 10))) return limited(res, w, "Too many requests from this device.");   // 10 an hour per IP address
  if ((w = wait("lock:" + to, 15 * MIN, 1))) return limited(res, w, "Too many wrong codes.");
  const today = new Date().toISOString().slice(0, 10);
  if (dayKey !== today) { dayKey = today; dayCount = 0; }
  if (dayCount >= (parseInt(DAILY_SMS_CAP, 10) || 300)) return reply(res, 503, { ok: false, error: "Codes are paused for today. Please try again tomorrow." });
  add("ls:" + to); add("lh:" + to); add("ld:" + to); add("ih:" + ip); dayCount++;                    // counted before the call, so parallel requests cannot slip through
  try {
    const { cc, national } = splitE164(to);
    const r = await mcAuthed("POST", "/verification/v3/send", { countryCode: cc, flowType: "SMS", mobileNumber: national, otpLength: String(OTP_LENGTH) });
    const code = mcCode(r), vid = r.j.data && r.j.data.verificationId;
    if (code === "200" && vid) return reply(res, 200, { ok: true, retryAfter: 60, expiresIn: OTP_MINUTES * 60, ticket: makeTicket(to, vid) });
    console.error("Message Central send failed:", r.status, code, r.j.message || (r.j.data && r.j.data.errorMessage) || "");
    if (code === "501") console.error("-> Check MC_CUSTOMER_ID on Render.");
    if (code === "800") return reply(res, 429, { ok: false, error: "Too many codes for this number. Please try again later.", retryAfter: 900 });
    if (code === "506") return limited(res, 60, "A code was just sent.");
    if (code === "511" || code === "400") return reply(res, 400, { ok: false, error: "This number cannot receive text messages. Check it and try again." });
    reply(res, 502, { ok: false, error: "We couldn't send the text message. Please try again in a minute." });
  } catch (e) {
    console.error("Message Central send failed:", e && (e.mcCode || e.name), e && e.mcStatus || "");
    if (e && e.message === "token") console.error("-> Token request failed. Check MC_CUSTOMER_ID and MC_PASSWORD on Render.");
    reply(res, 502, { ok: false, error: "We couldn't send the text message. Please try again in a minute." });
  }
}

async function smsCheck(d, ip, res) {
  if (!SMS_ON) return reply(res, 503, { ok: false, error: "Text-message codes are not available right now." });
  const to = toE164(d && d.phone), code = String((d && d.code) || "").replace(/\s/g, "");
  if (!to || !/^\d{4,8}$/.test(code)) return reply(res, 400, { ok: false, error: "Enter the " + OTP_LENGTH + "-digit code from the text message." });
  const tk = readTicket(d.ticket);
  if (!tk || tk.p !== to) return reply(res, 400, { ok: false, error: "This code expired. Request a new code." });
  if (usedPins.has(tk.i)) return reply(res, 400, { ok: false, error: "This code was already used. Request a new code." });
  let w;
  if ((w = wait("lock:" + to, 15 * MIN, 1))) return limited(res, w, "Too many wrong codes.");
  if ((w = wait("ic:" + ip, HOUR, 40))) return limited(res, w, "Too many attempts from this device.");
  add("ic:" + ip);
  const wrong = () => { add("fail:" + tk.i); if (recent("fail:" + tk.i, DAY).length >= PIN_ATTEMPTS) { add("lock:" + to); } add("failp:" + to); if (recent("failp:" + to, 15 * MIN).length >= PIN_ATTEMPTS) { add("lock:" + to); stamps.delete("failp:" + to); } };
  if (recent("fail:" + tk.i, DAY).length >= PIN_ATTEMPTS) return reply(res, 400, { ok: false, error: "Too many wrong tries for this code. Request a new code." });
  try {
    const r = await mcAuthed("POST", "/verification/v3/validateOtp", { verificationId: tk.i, code });
    const c = mcCode(r), status = r.j.data && r.j.data.verificationStatus;
    if (c === "200" && status === "VERIFICATION_COMPLETED") { usedPins.set(tk.i, tk.e); stamps.delete("failp:" + to); return reply(res, 200, { ok: true }); }
    if (c === "703") { usedPins.set(tk.i, tk.e); return reply(res, 400, { ok: false, error: "This code was already used. Request a new code." }); }
    if (c === "705" || c === "505") return reply(res, 400, { ok: false, error: "This code expired. Request a new code." });
    if (c === "800") return reply(res, 400, { ok: false, error: "Too many wrong tries for this code. Request a new code." });
    if (c === "702" || c === "700") { wrong(); return reply(res, 400, { ok: false, error: "Incorrect code. Try again." }); }
    console.error("Message Central verify failed:", r.status, c, r.j.message || (r.j.data && r.j.data.errorMessage) || "");
    reply(res, 502, { ok: false, error: "We couldn't check the code. Please try again." });
  } catch (e) {
    console.error("Message Central verify failed:", e && (e.mcCode || e.name));
    reply(res, 502, { ok: false, error: "We couldn't check the code. Please try again." });
  }
}

// ---------- HTTP ----------
const origins = ORIGIN.split(",").map(s => s.trim().replace(/\/+$/, "")).filter(Boolean);
http.createServer((req, res) => {
  const o = String(req.headers.origin || "").replace(/\/+$/, "");
  res.setHeader("Access-Control-Allow-Origin", origins.includes("*") ? "*" : origins.includes(o) ? o : origins[0] || "");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (req.method !== "POST") return res.end(req.url === "/health" ? JSON.stringify({ ok: true, sms: SMS_ON, push: !!(VAPID_PUBLIC && VAPID_PRIVATE) }) : "Wheel server is running");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").pop().trim();
  if ((hits[ip] = (hits[ip] || 0) + 1) > 120) return res.writeHead(429).end();
  let body = "", tooBig = false;
  req.on("data", c => { body += c; if (body.length > 10000) { tooBig = true; req.destroy(); } });
  req.on("end", () => {
    if (tooBig) return;
    let d; try { d = JSON.parse(body); } catch (e) { return res.writeHead(400).end(); }
    if (req.url === "/sms/send") return smsSend(d, ip, res).catch(() => reply(res, 500, { ok: false, error: "Something went wrong. Try again." }));
    if (req.url === "/sms/verify") return smsCheck(d, ip, res).catch(() => reply(res, 500, { ok: false, error: "Something went wrong. Try again." }));
    if (req.url === "/subscribe" && d && d.phone && d.subscription && d.subscription.endpoint) {
      const list = (subs[d.phone] || []).filter(s => s.endpoint !== d.subscription.endpoint);
      subs[d.phone] = [...list, d.subscription].slice(-3); save();
    } else if (req.url === "/notify" && d && d.to) {
      const to = String(d.to), from = String(d.from || "Wheel").slice(0, 60);
      if (d.type === "call") {
        stopRing(to);
        const data = { type: "call", from, callType: d.callType };
        let n = 1; push(to, data);
        ringing[to] = setInterval(() => { if (++n > 6) return stopRing(to); push(to, data); }, 5000);
      } else if (d.type === "cancel") {
        if (ringing[to]) { stopRing(to); push(to, { type: "cancel", from }); }
      } else push(to, { type: "message", from });
    } else return res.writeHead(404).end();
    res.writeHead(200).end("ok");
  });
}).listen(PORT);

// WheelApp SMS OTP server for Message Central VerifyNow (v3). Zero dependencies, Node 18+.
//   POST /sms/send   { phone | (countryCode + mobileNumber), purpose }  -> { ok:true, ticket }
//   POST /sms/verify { phone, code, ticket }                            -> { ok:true }
//   GET  /health                                                         -> which settings are present (never their values)
// Secrets live only in environment variables. They are never logged and never sent to the browser.
"use strict";
const http = require("http");
const crypto = require("crypto");

const env = (k, d = "") => String(process.env[k] || d).trim();
const CFG = {
  base: env("MC_BASE", "https://cpaas.messagecentral.com").replace(/\/+$/, ""),
  customerId: env("MC_CUSTOMER_ID"),
  keyB64: env("MC_KEY_BASE64") || (env("MC_PASSWORD") ? Buffer.from(env("MC_PASSWORD")).toString("base64") : ""),
  // Common mistake: the value pasted as MC_PASSWORD is already the base64 "key" from Message Central. We try it as-is as a second attempt.
  rawKeyFallback: !env("MC_KEY_BASE64") && /^[A-Za-z0-9+/]{8,}={0,2}$/.test(env("MC_PASSWORD")) && env("MC_PASSWORD").length % 4 === 0 ? env("MC_PASSWORD") : "",
  diagKey: env("DIAG_KEY"),
  hideDetails: env("HIDE_PROVIDER_DETAILS") === "1",
  email: env("MC_EMAIL"),
  authCountry: env("MC_AUTH_COUNTRY", "234"),
  secret: env("SERVER_SECRET"),
  origins: env("ALLOWED_ORIGINS", "*").split(",").map((s) => s.trim()).filter(Boolean),
  otpLength: env("MC_OTP_LENGTH", "6"),
  port: parseInt(env("PORT", "3000"), 10),
};

// ---------- safe logging: never print tokens, keys, passwords or full phone numbers ----------
const clean = (x) => String(x == null ? "" : typeof x === "object" ? (x.message || JSON.stringify(x)) : x).replace(/[^\x20-\x7E]/g, "").slice(0, 100);
const detail = (code, msg) => CFG.hideDetails ? "" : " [Message Central " + (code || "?") + (clean(msg) ? ": " + clean(msg) : "") + "]";
const maskPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.length > 6 ? d.slice(0, 3) + "****" + d.slice(-3) : "***"; };
const log = (level, msg, extra) => console[level === "error" ? "error" : "log"](JSON.stringify({ t: new Date().toISOString(), level, msg, ...(extra || {}) }));

// ---------- phone formatting ----------
// Returns { cc: "234", national: "8034926815" } or { error }.
const CALLING_CODES = ["1","7","20","27","30","31","32","33","34","36","39","40","41","43","44","45","46","47","48","49","51","52","53","54","55","56","57","58","60","61","62","63","64","65","66","81","82","84","86","90","91","92","93","94","95","98","211","212","213","216","218","220","221","222","223","224","225","226","227","228","229","230","231","232","233","234","235","236","237","238","239","240","241","242","243","244","245","248","249","250","251","252","253","254","255","256","257","258","260","261","262","263","264","265","266","267","268","269","351","352","353","354","355","356","357","358","359","370","371","372","373","374","375","380","381","385","386","387","420","421","852","880","886","960","961","962","963","964","965","966","967","968","971","972","973","974","975","976","977","992","993","994","995","996","998"];
function parsePhone(body) {
  let cc = String(body.countryCode || "").replace(/\D/g, "");
  let nat = String(body.mobileNumber || "").replace(/\D/g, "");
  if (!cc || !nat) {
    const all = String(body.phone || "").replace(/\D/g, "");
    if (!all) return { error: "Enter a phone number." };
    cc = ""; CALLING_CODES.forEach((c) => { if (all.startsWith(c) && c.length > cc.length) cc = c; });
    if (!cc) return { error: "This phone number's country code is not recognised." };
    nat = all.slice(cc.length);
  }
  nat = nat.replace(/^0+/, "");                         // 0803... -> 803...   (a local trunk "0" must never be sent with the country code)
  if (cc === "234") {                                   // Nigeria: 10 digits, mobile ranges start 7, 8 or 9 (70x 80x 81x 90x 91x)
    if (!/^[789][01]\d{8}$/.test(nat)) return { error: "That doesn't look like a valid Nigerian mobile number. Use 10 digits, e.g. 803 123 4567." };
  } else if (nat.length < 6 || nat.length > 14) return { error: "That phone number isn't the right length." };
  return { cc, national: nat };
}

// ---------- signed tickets: bind a verificationId to one phone number, expire after 10 minutes ----------
const b64u = (b) => Buffer.from(b).toString("base64url");
const sign = (data) => crypto.createHmac("sha256", CFG.secret).update(data).digest("base64url");
function makeTicket(phoneKey, verificationId) {
  const payload = b64u(JSON.stringify({ p: phoneKey, v: String(verificationId), e: Date.now() + 10 * 60 * 1000 }));
  return payload + "." + sign(payload);
}
function readTicket(ticket, phoneKey) {
  const [payload, sig] = String(ticket || "").split(".");
  if (!payload || !sig) return null;
  const good = sign(payload);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const t = JSON.parse(Buffer.from(payload, "base64url").toString()); return t.p === phoneKey && t.e > Date.now() ? t : null; } catch (e) { return null; }
}

// ---------- Message Central ----------
let tokenCache = { token: "", exp: 0 };
async function mc(path, { method = "GET", token = "", query = {} } = {}) {
  const qs = new URLSearchParams(query).toString();
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(CFG.base + path + (qs ? "?" + qs : ""), { method, headers: Object.assign({ accept: "*/*" }, token ? { authToken: token } : {}), signal: ctl.signal });
    const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch (e) { j = { raw: text.slice(0, 200) }; }
    return { status: r.status, body: j };
  } finally { clearTimeout(timer); }
}
let tokenMode = "";
async function getToken(force) {
  if (!force && tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const keys = [["base64-of-password", CFG.keyB64]].concat(CFG.rawKeyFallback ? [["raw-key", CFG.rawKeyFallback]] : []);
  let last = { http: 0, msg: "no response" };
  for (const [mode, key] of keys) {
    const q = { customerId: CFG.customerId, key, scope: "NEW", country: CFG.authCountry };
    if (CFG.email) q.email = CFG.email;
    let r; try { r = await mc("/auth/v1/authentication/token", { query: q }); } catch (e) { last = { http: 0, msg: "cannot reach " + new URL(CFG.base).hostname + " (" + clean((e.cause && e.cause.code) || e.name) + ")" }; break; }
    const tok = r.body && r.body.token;
    if (r.status === 200 && tok) { tokenMode = mode; tokenCache = { token: tok, exp: Date.now() + 25 * 60 * 1000 }; return tok; }
    last = { http: r.status, msg: clean((r.body && (r.body.message || r.body.errorMessage || r.body.error || r.body.raw)) || "") };
  }
  // log only status + provider message (no key, no password, no customer id)
  log("error", "mc_token_failed", { httpStatus: last.http, providerMessage: last.msg });
  const e = new Error("token"); e.kind = "auth"; e.info = last; throw e;
}
async function withToken(fn) {
  let tok = await getToken(false), r = await fn(tok);
  if (r.status === 401 || r.status === 403 || (r.body && String(r.body.responseCode) === "401")) { tok = await getToken(true); r = await fn(tok); }
  return r;
}

// Friendly text for Message Central responseCodes (documented codes only)
const MC_ERRORS = {
  506: "A code was already requested for this number. Please wait a moment and try again.",
  511: "This country code isn't supported.",
  700: "Verification failed. Request a new code.",
  702: "Incorrect code. Check it and try again.",
  703: "This code was already used. Request a new one.",
  705: "That code has expired. Request a new one.",
  800: "Too many attempts. Please wait before trying again.",
};

// ---------- abuse protection (in memory; fine for a single Render instance) ----------
const lastSend = new Map(), hourly = new Map(), ipHits = new Map(), badTries = new Map();
function limited(map, key, max, windowMs) {
  const now = Date.now(), arr = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { map.set(key, arr); return Math.ceil((windowMs - (now - arr[0])) / 1000); }
  arr.push(now); map.set(key, arr); return 0;
}

// ---------- HTTP ----------
function corsHeaders(req) {
  const o = req.headers.origin || "", any = CFG.origins.includes("*");
  const allow = any ? "*" : CFG.origins.includes(o) ? o : "";
  return Object.assign({ "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600", "Vary": "Origin" }, allow ? { "Access-Control-Allow-Origin": allow } : {});
}
const send = (req, res, code, obj) => { res.writeHead(code, Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, corsHeaders(req))); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok, no) => { let s = ""; req.on("data", (c) => { s += c; if (s.length > 10000) { no(new Error("big")); req.destroy(); } }); req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } }); });
const configured = () => !!(CFG.customerId && CFG.keyB64 && CFG.secret);

async function handleSend(req, res) {
  const body = await readBody(req);
  const ph = parsePhone(body); if (ph.error) return send(req, res, 400, { ok: false, error: ph.error });
  const key = ph.cc + ph.national, m = maskPhone(key);
  const wait = limited(lastSend, key, 1, 60 * 1000);   if (wait) return send(req, res, 429, { ok: false, error: "Please wait " + wait + " seconds before asking for another code.", retryAfter: wait });
  if (limited(hourly, key, 5, 3600 * 1000)) return send(req, res, 429, { ok: false, error: "Too many codes requested for this number. Try again in an hour.", retryAfter: 3600 });
  let r;
  try { r = await withToken((tok) => mc("/verification/v3/send", { method: "POST", token: tok, query: { countryCode: ph.cc, mobileNumber: ph.national, flowType: "SMS", type: "OTP", otpLength: CFG.otpLength, customerId: CFG.customerId } })); }
  catch (e) {
    if (e.kind === "auth") return send(req, res, 502, { ok: false, error: "The SMS service rejected our login (Message Central token request failed" + (CFG.hideDetails ? "" : ": HTTP " + e.info.http + (e.info.msg ? ", " + e.info.msg : "")) + "). Check MC_CUSTOMER_ID / MC_PASSWORD on the server.", provider: { stage: "token", http: e.info.http, message: e.info.msg } });
    const why = clean((e.cause && e.cause.code) || e.name); log("error", "mc_send_network", { phone: m, why }); return send(req, res, 502, { ok: false, error: "Could not reach the SMS provider (" + why + "). Please try again.", provider: { stage: "send", http: 0, message: why } });
  }
  const b = r.body || {}, d = b.data || {}, code = Number(b.responseCode || d.responseCode || r.status);
  if (r.status === 200 && code === 200 && d.verificationId) {
    log("log", "otp_sent", { phone: m, mcHttp: r.status });
    return send(req, res, 200, { ok: true, ticket: makeTicket(key, d.verificationId), timeout: Number(d.timeout) || 60 });
  }
  lastSend.delete(key);                                     // a failed send must not lock the person out for a minute
  log("error", "mc_send_failed", { phone: m, httpStatus: r.status, responseCode: b.responseCode, message: String(b.message || b.errorMessage || d.errorMessage || b.raw || "").slice(0, 160) });
  const pmsg = clean(b.message || b.errorMessage || d.errorMessage || b.raw || "");
  send(req, res, 502, { ok: false, error: (MC_ERRORS[code] || "We couldn't send the text message.") + (MC_ERRORS[code] ? "" : detail(b.responseCode || r.status, pmsg)), provider: { stage: "send", http: r.status, code: b.responseCode || null, message: pmsg } });
}

async function handleVerify(req, res) {
  const body = await readBody(req);
  const ph = parsePhone(body); if (ph.error) return send(req, res, 400, { ok: false, error: ph.error });
  const key = ph.cc + ph.national, m = maskPhone(key), code = String(body.code || "").trim();
  if (!/^[A-Za-z0-9]{4,8}$/.test(code)) return send(req, res, 400, { ok: false, error: "Enter the code from the text message." });
  const t = readTicket(body.ticket || body.verificationId, key);
  if (!t) return send(req, res, 400, { ok: false, error: "This code request has expired. Tap Resend OTP to get a new one." });
  let r;
  try { r = await withToken((tok) => mc("/verification/v3/validateOtp", { token: tok, query: { verificationId: t.v, code, customerId: CFG.customerId } })); }
  catch (e) {
    if (e.kind === "auth") return send(req, res, 502, { ok: false, error: "The SMS service rejected our login (HTTP " + e.info.http + "). Check MC_CUSTOMER_ID / MC_PASSWORD on the server.", provider: { stage: "token", http: e.info.http, message: e.info.msg } });
    const why = clean((e.cause && e.cause.code) || e.name); log("error", "mc_verify_network", { phone: m, why }); return send(req, res, 502, { ok: false, error: "Could not reach the SMS provider (" + why + "). Please try again." });
  }
  const b = r.body || {}, d = b.data || {}, rc = Number(b.responseCode || r.status);
  if (r.status === 200 && rc === 200 && /COMPLETED/i.test(String(d.verificationStatus || ""))) { log("log", "otp_verified", { phone: m }); return send(req, res, 200, { ok: true }); }
  const n = (badTries.get(t.v) || 0) + 1; badTries.set(t.v, n);
  log("error", "mc_verify_failed", { phone: m, httpStatus: r.status, responseCode: b.responseCode, status: d.verificationStatus || "" });
  if (n >= 8) return send(req, res, 429, { ok: false, error: "Too many wrong attempts. Request a new code." });
  send(req, res, 400, { ok: false, error: MC_ERRORS[rc] || ("Incorrect or expired code. Try again." + detail(b.responseCode || r.status, b.message)), provider: { stage: "verify", http: r.status, code: b.responseCode || null, message: clean(b.message) } });
}

// GET /diag?key=<DIAG_KEY>  : proves the Message Central login works. Sends NO SMS. Never returns a secret. Disabled unless DIAG_KEY is set.
async function handleDiag(req, res) {
  if (!CFG.diagKey) return send(req, res, 404, { ok: false, error: "Not found." });
  const given = String(new URL(req.url, "http://x").searchParams.get("key") || "");
  if (limited(ipHits, "diag" + (req.headers["x-forwarded-for"] || req.socket.remoteAddress), 20, 10 * 60 * 1000)) return send(req, res, 429, { ok: false, error: "Slow down." });
  const a = crypto.createHash("sha256").update(given).digest(), b = crypto.createHash("sha256").update(CFG.diagKey).digest();
  if (!crypto.timingSafeEqual(a, b)) return send(req, res, 403, { ok: false, error: "Wrong key." });
  const out = { ok: true, env: { MC_CUSTOMER_ID: !!CFG.customerId, MC_PASSWORD_or_KEY: !!CFG.keyB64, MC_EMAIL: !!CFG.email, SERVER_SECRET: !!CFG.secret }, authCountry: CFG.authCountry, providerHost: new URL(CFG.base).hostname, hints: [] };
  if (!CFG.customerId || !CFG.keyB64) { out.tokenOk = false; out.hints.push("MC_CUSTOMER_ID and MC_PASSWORD (or MC_KEY_BASE64) are not both set on Render."); return send(req, res, 200, out); }
  if (!/^C-/i.test(CFG.customerId)) out.hints.push("Message Central customer IDs normally start with 'C-'. Copy it exactly from your dashboard.");
  try { await getToken(true); out.tokenOk = true; out.authMode = tokenMode; if (tokenMode === "raw-key") out.hints.push("Your MC_PASSWORD is already the base64 key. It works, but better to move it to MC_KEY_BASE64."); }
  catch (e) { out.tokenOk = false; out.provider = { http: e.info && e.info.http, message: e.info && e.info.msg }; out.hints.push("Message Central refused the login. Re-check MC_CUSTOMER_ID, the password, MC_EMAIL and MC_AUTH_COUNTRY (must match the account's registered country)."); }
  send(req, res, 200, out);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split("?")[0];
    if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders(req)); return res.end(); }
    if (req.method === "GET" && (url === "/" || url === "/health")) return send(req, res, 200, { ok: true, service: "wheel-sms", configured: configured(), has: { MC_CUSTOMER_ID: !!CFG.customerId, MC_PASSWORD_or_KEY: !!CFG.keyB64, MC_EMAIL: !!CFG.email, SERVER_SECRET: !!CFG.secret } });
    if (req.method === "GET" && url === "/diag") return await handleDiag(req, res);
    if (req.method !== "POST") return send(req, res, 404, { ok: false, error: "Not found." });
    if (limited(ipHits, req.headers["x-forwarded-for"] || req.socket.remoteAddress, 40, 10 * 60 * 1000)) return send(req, res, 429, { ok: false, error: "Too many requests. Slow down.", retryAfter: 600 });
    if (!configured()) { log("error", "server_not_configured", {}); return send(req, res, 503, { ok: false, error: "SMS is not set up on the server yet." }); }
    if (url === "/sms/send") return await handleSend(req, res);
    if (url === "/sms/verify") return await handleVerify(req, res);
    send(req, res, 404, { ok: false, error: "Not found." });
  } catch (e) { log("error", "unhandled", { name: e.name, message: String(e.message).slice(0, 120) }); send(req, res, 500, { ok: false, error: "Something went wrong. Please try again." }); }
});

if (process.argv.includes("--check")) {            // npm run check: proves the Message Central login works, sends nothing
  (async () => {
    console.log("customer id set:", !!CFG.customerId, "| key/password set:", !!CFG.keyB64, "| email set:", !!CFG.email, "| SERVER_SECRET set:", !!CFG.secret);
    try { await getToken(true); console.log("Message Central token: OK via " + tokenMode + " (token not printed)"); process.exit(0); }
    catch (e) { console.log("Message Central token: FAILED: HTTP " + e.info.http + (e.info.msg ? ", " + e.info.msg : "")); process.exit(1); }
  })();
} else if (require.main === module) {
  server.listen(CFG.port, () => log("log", "listening", { port: CFG.port, configured: configured() }));
}
module.exports = { server, parsePhone };

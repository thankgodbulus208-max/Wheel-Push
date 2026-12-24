// WheelApp ads API. Env: PAYSTACK_SECRET_KEY, PAYSTACK_WEBHOOK_SECRET (optional), ADMIN_KEY, APP_URL, PUBLIC_URL, FIREBASE_SERVICE_ACCOUNT (JSON), FIREBASE_DB_URL
const http = require("http"), crypto = require("crypto");
const PLACES = ["discover", "video", "status"], MIN = { NGN: 1000, USD: 1 }, DAY = 864e5;
const hex = n => crypto.randomBytes(n).toString("hex"), sha = s => crypto.createHash("sha256").update(s).digest("hex");

// Test keys only, unless ALLOW_LIVE=true is set deliberately.
const keyOk = env => /^sk_test_/.test(env.PAYSTACK_SECRET_KEY || "") || (env.ALLOW_LIVE === "true" && /^sk_live_/.test(env.PAYSTACK_SECRET_KEY || ""));
const same = (hex, mac) => /^[0-9a-f]{128}$/.test(hex) && crypto.timingSafeEqual(Buffer.from(hex, "hex"), mac);
// New Paystack-Signature (signing secret) when configured and sent; otherwise the older secret-key header.
function signed(env, headers, raw) {
  const header = headers["paystack-signature"], secret = env.PAYSTACK_WEBHOOK_SECRET;
  if (header && secret) {
    const parts = header.split(",").map(x => x.trim()), t = (parts.find(x => x.startsWith("t=")) || "").slice(2);
    if (!(Math.abs(Date.now() / 1000 - t) <= 300)) return false;
    const mac = crypto.createHmac("sha512", secret).update(t + ".").update(raw).digest();
    return parts.some(x => x.startsWith("v1=") && same(x.slice(x.indexOf(":") + 1), mac));
  }
  return same(headers["x-paystack-signature"] || "", crypto.createHmac("sha512", env.PAYSTACK_SECRET_KEY).update(raw).digest());
}

function create(db, env, fetchFn = fetch) {
  const hits = new Map();
  const get = async p => (await db.ref(p).once("value")).val();
  const paystack = async (path, body) => (await fetchFn("https://api.paystack.co/transaction/" + path, {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { Authorization: "Bearer " + env.PAYSTACK_SECRET_KEY, "Content-Type": "application/json" } })).json();

  async function confirm(id) {             // the only place an ad becomes paid
    if (!keyOk(env)) return false;
    const ad = /^w[a-f0-9]{24}$/.test(id) && await get("adCampaigns/" + id);
    if (!ad) return false;
    if (ad.paid) return true;
    const r = await paystack("verify/" + id), d = r.data || {};
    if (!r.status || d.status !== "success" || d.reference !== id || (d.requested_amount ?? d.amount) !== ad.amount * 100 || d.currency !== ad.currency
      || d.domain !== (env.PAYSTACK_SECRET_KEY.startsWith("sk_live_") ? "live" : "test")) return false;
    await db.ref("adCampaigns/" + id).update({ paid: true, paidAt: Date.now(), status: "review" });
    return true;
  }

  async function route(method, url, body, raw, headers, ip) {
    const q = url.searchParams, path = url.pathname, now = Date.now();
    if (path === "/api/ads/webhook") {
      if (!keyOk(env) || !signed(env, headers, raw)) return [401, {}];
      if (body.event === "charge.success") {
        const id = String(body.data.reference);
        if (!await confirm(id) && /^w[a-f0-9]{24}$/.test(id) && await get("adCampaigns/" + id)) return [500, {}];   // Paystack retries
      }
      return [200, {}];
    }
    if (path.startsWith("/api/ads/media/")) {
      const m = await get("adMedia/" + path.split("/").pop().replace(/\W/g, ""));
      return m ? [200, m] : [404, {}];
    }
    if (path === "/api/ads/admin") {       // GET lists campaigns; POST {id, status: approved|rejected}
      if (!env.ADMIN_KEY || headers["x-admin-key"] !== env.ADMIN_KEY) return [401, { error: "Not allowed" }];
      if (method === "GET") return [200, await get("adCampaigns") || {}];
      const ad = await get("adCampaigns/" + String(body.id).replace(/\W/g, ""));
      if (!ad || !ad.paid || !["approved", "rejected"].includes(body.status)) return [400, { error: "Only paid ads can be reviewed" }];
      await db.ref("adCampaigns/" + body.id).update({ status: body.status, reports: null });
      return [200, { ok: true }];
    }
    if (path === "/health") return [200, { ok: true, payments: keyOk(env) ? env.PAYSTACK_SECRET_KEY.slice(3, 7) : "off" }];
    if (path !== "/api/ads") return [404, { error: "Not found" }];

    if (method === "GET" && q.get("verify")) return [200, { ok: await confirm(q.get("verify")) }];
    if (method === "GET" && q.get("mine")) {     // id.token pairs: only the creator has the token
      const out = [];
      for (const pair of q.get("mine").split(",").slice(0, 30)) {
        const [id, token] = pair.split("."), ad = /^w[a-f0-9]{24}$/.test(id) && await get("adCampaigns/" + id);
        if (ad && ad.owner === sha(token || "")) out.push({ biz: ad.biz, status: ad.status, start: ad.start, end: ad.end, impressions: ad.impressions || 0, views: ad.views || 0, clicks: ad.clicks || 0 });
      }
      return [200, out];
    }
    if (method === "GET") {
      const all = await get("adCampaigns") || {};
      return [200, Object.entries(all).filter(([, a]) => a.paid && a.status === "approved" && a.start <= now && a.end > now)
        .map(([id, a]) => ({ id, biz: a.biz, desc: a.desc, url: a.url, end: a.end, placements: a.placements, type: a.type, media: env.PUBLIC_URL + "/api/ads/media/" + id }))];
    }

    if (body.action === "hit" || body.action === "report") {
      const id = String(body.id).replace(/\W/g, ""), type = body.action === "report" ? "reports" : body.type;
      if (!["impressions", "views", "clicks", "reports"].includes(type) || !await get("adCampaigns/" + id)) return [400, {}];
      if (type === "reports") {
        await db.ref(`adCampaigns/${id}/reports/${sha(ip).slice(0, 16)}`).set({ reason: String(body.reason || "").slice(0, 200), at: now });
        if (Object.keys(await get(`adCampaigns/${id}/reports`) || {}).length >= 5) await db.ref("adCampaigns/" + id).update({ status: "review" });
      } else {
        const key = ip + id + type;
        if (now - (hits.get(key) || 0) > 30000) { hits.set(key, now); if (hits.size > 50000) hits.clear(); await db.ref(`adCampaigns/${id}/${type}`).transaction(n => (n || 0) + 1); }
      }
      return [200, { ok: true }];
    }

    if (!keyOk(env)) return [503, { error: "Payments are not set up on the server yet." }];
    const { biz, desc, email, phone, currency } = body, amount = Math.round(+body.amount), days = Math.round(+body.days), start = +body.start;
    const link = String(body.url || ""), media = String(body.media || "");
    const type = (/^data:(image)\/(jpeg|png|webp);base64,/.exec(media) || /^data:(video)\/(mp4|webm)[^,]*;base64,/.exec(media) || [])[1];
    const placements = PLACES.filter(p => [].concat(body.placements).includes(p));
    const error = !String(biz || "").trim() || !String(desc || "").trim() ? "Add a business name and description."
      : !/^\S+@\S+\.\S+$/.test(email) ? "Enter a valid email." : !/^https:\/\/\S+$/.test(link) ? "Your link must start with https://"
      : !type || media.length > 8e6 ? "Use an image, or an MP4/WebM video under 5 MB." : !placements.length ? "Choose at least one placement."
      : !(days >= 1 && days <= 90) || !(start > now - DAY && start < now + 90 * DAY) ? "Check the campaign dates."
      : !MIN[currency] || !(amount >= MIN[currency]) ? "Minimum budget is ₦1,000 or $1." : "";
    if (error) return [400, { error }];
    const id = "w" + hex(12), token = hex(16);
    await db.ref("adMedia/" + id).set(media);
    await db.ref("adCampaigns/" + id).set({ biz: String(biz).slice(0, 60), desc: String(desc).slice(0, 90), url: link, email, phone: String(phone || ""), type, placements, amount, currency, start, end: start + days * DAY, owner: sha(token), paid: false, status: "unpaid", created: now });
    const r = await paystack("initialize", { email, amount: amount * 100, currency, reference: id, callback_url: env.APP_URL });
    return r.status ? [200, { id, token, pay: r.data.authorization_url }] : [502, { error: "Paystack refused the payment: " + r.message }];
  }

  return http.createServer((req, res) => {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, x-admin-key" };
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    const chunks = []; let size = 0;
    req.on("data", c => { size += c.length; size > 9e6 ? req.destroy() : chunks.push(c); });
    req.on("end", async () => {
      try {
        const raw = Buffer.concat(chunks), body = raw.length ? JSON.parse(raw) : {};
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").pop().trim();
        const [code, out] = await route(req.method, new URL(req.url, "http://x"), body, raw, req.headers, ip);
        if (typeof out === "string") { const [head, b64] = out.split(","); return res.writeHead(code, { ...cors, "Content-Type": head.slice(5).split(";")[0] }).end(Buffer.from(b64, "base64")); }
        res.writeHead(code, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify(out));
      } catch (e) { console.error(e); res.writeHead(500, cors).end('{"error":"Server error. Please try again."}'); }
    });
  });
}
module.exports = create;
if (require.main === module) {
  const env = process.env;
  env.PUBLIC_URL ||= env.RENDER_EXTERNAL_URL;
  const missing = ["PAYSTACK_SECRET_KEY", "ADMIN_KEY", "APP_URL", "PUBLIC_URL", "FIREBASE_SERVICE_ACCOUNT", "FIREBASE_DB_URL"].filter(k => !env[k]);
  if (missing.length || !keyOk(env)) { console.error(missing.length ? "Missing: " + missing.join(", ") : "Use an sk_test_ key (live needs ALLOW_LIVE=true)."); process.exit(1); }
  const { initializeApp, cert } = require("firebase-admin/app"), { getDatabase } = require("firebase-admin/database");
  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)), databaseURL: env.FIREBASE_DB_URL });
  create(getDatabase(), env).listen(process.env.PORT || 3000);
}

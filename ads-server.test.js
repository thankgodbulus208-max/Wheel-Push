const assert = require("assert"), crypto = require("crypto"), create = require("./ads-server");
const data = {}, walk = p => p.split("/").reduce((o, k) => [o[0][o[1]] ||= {}, k], [{ r: data }, "r"]);
const db = { ref: p => { const [o, k] = walk(p); return {
  once: async () => ({ val: () => o[k] ?? null }), set: async v => { o[k] = v; }, update: async v => { o[k] = { ...o[k], ...v }; }, transaction: async f => { o[k] = f(typeof o[k] === "number" ? o[k] : null); } }; } };
let paid = false, sent;
const fake = async (u, o) => ({ json: async () => { if (o.body) { sent = JSON.parse(o.body); return { status: true, data: { authorization_url: "https://pay" } }; }
  return { status: true, data: { status: paid ? "success" : "abandoned", reference: u.split("/").pop(), domain: "test", amount: sent.amount + 500, requested_amount: sent.amount, currency: sent.currency } }; } });
const srv = create(db, { PAYSTACK_SECRET_KEY: "sk_test_x", PAYSTACK_WEBHOOK_SECRET: "whsec_y", ADMIN_KEY: "a" }, fake).listen(0, async () => {
  const api = "http://localhost:" + srv.address().port + "/api/ads";
  const req = async (q, body, headers) => { const r = await fetch(api + q, body && { method: "POST", headers, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  const good = { biz: "A", desc: "d", email: "a@b.co", url: "https://x.co", media: "data:image/png;base64,AAAA", placements: ["status"], days: 2, start: Date.now(), amount: 2000, currency: "NGN" };
  assert.equal((await req("", { ...good, amount: 5 }))[0], 400);
  const id = (await req("", good))[1].id, other = (await req("", { ...good, biz: "B" }))[1].id;
  assert.equal((await req("?verify=" + id))[1].ok, false);
  assert.equal((await req("/admin", { id, status: "approved" }, { "x-admin-key": "a" }))[0], 400);
  assert.equal((await req("/webhook", { event: "charge.success", data: { reference: id } }, { "x-paystack-signature": "bad" }))[0], 401);
  paid = true;
  const hook = { event: "charge.success", data: { reference: id } };
  await req("/webhook", hook, { "x-paystack-signature": crypto.createHmac("sha512", "sk_test_x").update(JSON.stringify(hook)).digest("hex") });
  const t = Math.floor(Date.now() / 1000), h2 = { event: "charge.success", data: { reference: other } };
  const sign = at => `t=${at},v1=whk_1:` + crypto.createHmac("sha512", "whsec_y").update(at + "." + JSON.stringify(h2)).digest("hex");
  assert.equal((await req("/webhook", h2, { "paystack-signature": sign(t - 999) }))[0], 401);   // replay
  assert.equal((await req("/webhook", h2, { "paystack-signature": sign(t) }))[0], 200);
  assert.equal(data.adCampaigns[other].status, "review");
  const live = create(db, { PAYSTACK_SECRET_KEY: "sk_live_x" }, fake).listen(0);
  const r = await fetch("http://localhost:" + live.address().port + "/api/ads", { method: "POST", body: JSON.stringify(good) });
  assert.equal(r.status, 503); live.close();                        // live key refused
  assert.equal((await req(""))[1].length, 0);                       // paid, not yet approved
  for (const x of [id, other]) await req("/admin", { id: x, status: "approved" }, { "x-admin-key": "a" });
  assert.equal((await req(""))[1].length, 2);                       // two advertisers
  await req("", { action: "hit", id, type: "clicks" }); assert.equal(data.adCampaigns[id].clicks, 1);
  data.adCampaigns[id].end = 1; await req("/admin", { id: other, status: "rejected" }, { "x-admin-key": "a" });
  assert.equal((await req(""))[1].length, 0);                       // expired and rejected
  console.log("All server tests passed"); srv.close();
});

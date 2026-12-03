// Wheel push server: stores phone -> push subscriptions, and wakes a phone when someone messages it.
// Notifications only say "New message" from a name; message text never passes through here.
const express = require("express"), cors = require("cors"), webpush = require("web-push"), fs = require("fs");
const { VAPID_PUBLIC, VAPID_PRIVATE, CONTACT = "mailto:you@example.com", ORIGIN = "*", PORT = 3000 } = process.env;
webpush.setVapidDetails(CONTACT, VAPID_PUBLIC, VAPID_PRIVATE);
const FILE = "subs.json"; let subs = {};
try { subs = JSON.parse(fs.readFileSync(FILE)); } catch (e) {}
const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(subs)); } catch (e) {} };
const phone = p => String(p || "").replace(/\D/g, "");
const app = express(); app.set("trust proxy", 1);
app.use(cors({ origin: ORIGIN === "*" ? true : ORIGIN.split(",") })); app.use(express.json({ limit: "20kb" }));
app.post("/subscribe", (req, res) => {
  const p = phone(req.body.phone), s = req.body.subscription;
  if (!p || !s || !s.endpoint) return res.sendStatus(400);
  subs[p] = (subs[p] || []).filter(x => x.endpoint !== s.endpoint).concat(s).slice(-5); save(); res.sendStatus(200);
});
const hits = {};
app.post("/notify", async (req, res) => {
  const to = phone(req.body.to), from = String(req.body.from || "Wheel").slice(0, 40);
  const k = req.ip + ":" + to, now = Date.now();
  hits[k] = (hits[k] || []).filter(t => now - t < 60000);
  if (hits[k].length >= 20) return res.sendStatus(429);
  hits[k].push(now);
  const payload = JSON.stringify({ title: from, body: "New message", url: "/" });
  await Promise.all((subs[to] || []).map(s => webpush.sendNotification(s, payload).catch(e => {
    if (e.statusCode === 404 || e.statusCode === 410) subs[to] = subs[to].filter(x => x !== s);
  })));
  save(); res.sendStatus(200);
});
app.get("/", (q, r) => r.send("ok"));
app.listen(PORT);

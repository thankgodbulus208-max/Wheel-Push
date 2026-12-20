// Safe remote check. Sends NO real SMS and needs NO credentials.
//   node check-remote.js <server-url> [your-site-origin] [--diag-key KEY] [--no-post]
// The one POST uses a deliberately invalid number (+234 123), which no provider can deliver to.
const args = process.argv.slice(2), flag = (f) => args.includes(f), val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : ""; };
const pos = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--diag-key");
const base = (pos[0] || "").replace(/\/+$/, ""), origin = pos[1] || "https://example.com", diagKey = val("--diag-key");
if (!base) { console.log("usage: node check-remote.js <server-url> [your-site-origin] [--diag-key KEY] [--no-post]"); process.exit(2); }
let bad = 0; const say = (ok, msg, hint) => { if (!ok) bad++; console.log((ok ? "PASS " : "FAIL ") + msg + (!ok && hint ? "\n     -> " + hint : "")); };
const peek = (t) => String(t).replace(/\s+/g, " ").slice(0, 110);
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(body ? { "Content-Type": "application/json", Origin: origin } : {}, headers || {}), body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) {}
  console.log("     " + method + " " + path + " -> HTTP " + r.status + " (" + (r.headers.get("content-type") || "no content-type").split(";")[0] + ") " + peek(text));
  return { s: r.status, j, text, h: r.headers };
}
(async () => {
  console.log("Checking " + base + "  (the first call can take ~60 s if Render is asleep)\n");
  let root; try { root = await call("GET", "/"); } catch (e) { return say(false, "server reachable", "No answer: " + (e.cause && e.cause.code || e.message) + ". Check the URL and that the service is deployed and running on Render."); }
  const hl = await call("GET", "/health").catch(() => ({ s: 0, j: null }));
  const h = hl.j && hl.j.service ? hl.j : root.j;
  const isSms = !!(h && h.service === "wheel-sms");
  say(isSms, "this service runs the WheelApp SMS server code", "It does not. GET / returned " + JSON.stringify(peek(root.text)) + " instead of {\"service\":\"wheel-sms\"}. This URL is a different program (e.g. your push-notification server). Deploy the sms-server folder as its own Render service and use ITS url.");
  if (isSms) say(h.configured === true, "all server settings are present", "missing: " + Object.keys(h.has || {}).filter((k) => !h.has[k]).join(", ") + "  (Render > Environment)");
  if (diagKey && isSms) {
    const d = await call("GET", "/diag?key=" + encodeURIComponent(diagKey)).catch(() => null);
    if (d && d.j) { say(d.j.tokenOk === true, "Message Central login (token) works" + (d.j.authMode ? " [" + d.j.authMode + "]" : ""), "Message Central said HTTP " + (d.j.provider && d.j.provider.http) + ": " + (d.j.provider && d.j.provider.message)); (d.j.hints || []).forEach((x) => console.log("     hint: " + x)); }
  }
  if (!flag("--no-post")) {
    const s = await call("POST", "/sms/send", { phone: "+234 123", purpose: "register" }).catch(() => ({ s: 0 }));
    say(s.s === 400 && s.j && /Nigerian/i.test(s.j.error || ""), "POST /sms/send exists and validates Nigerian numbers", s.s === 404 || s.s === 405 ? "No /sms/send route on this server." : "Unexpected answer above. If it contains wording from your OLD server, that server is answering instead of the SMS server.");
    const v = await call("POST", "/sms/verify", { phone: "+234 8034926815", code: "123456", ticket: "bad" }).catch(() => ({ s: 0 }));
    say(v.s === 400 && v.j && /expired/i.test(v.j.error || ""), "POST /sms/verify exists and rejects a fake ticket", "Unexpected answer above.");
  }
  const o = await fetch(base + "/sms/send", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } }).catch(() => null);
  const ao = o && o.headers.get("access-control-allow-origin");
  say(ao === "*" || ao === origin, "CORS allows " + origin, "Allow-Origin was " + JSON.stringify(ao) + ". Set ALLOWED_ORIGINS on Render to include this exact origin (https://… with no trailing slash), or *. Vercel gives every deployment its own address, so a fixed list must include your production domain AND any preview address you test from.");
  console.log(bad ? "\n" + bad + " problem(s) found." : "\nLooks correctly set up. The last step is one real OTP to your own phone.");
  process.exit(bad ? 1 : 0);
})();

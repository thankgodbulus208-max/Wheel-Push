# Wheel: push, call server, and real-user test

## 1. Push notifications (about 15 min)
1. On your computer: `npx web-push generate-vapid-keys` (gives a public and a private key).
2. Put this folder on GitHub, then create a free Web Service on render.com from it.
   Environment: `VAPID_PUBLIC`, `VAPID_PRIVATE`, `CONTACT` (mailto:you@email.com).
3. Open the app once on each phone and run in the browser console, using your Render address and the PUBLIC key:
   `setWheelPush("https://YOUR-APP.onrender.com", "YOUR_PUBLIC_KEY")`
4. Your `sw.js` must show the notification. If it has no push handler, add:
```js
self.addEventListener("push", e => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.title || "Wheel", { body: d.body || "New message", icon: "icon-192.png", data: { url: d.url || "/" } }));
});
self.addEventListener("notificationclick", e => { e.notification.close(); e.waitUntil(clients.openWindow(e.notification.data.url || "/")); });
```
Render's free plan sleeps and forgets saved phones on restart. Use a paid instance, or add a disk, for real use.

## 2. Call server (about 10 min)
1. Create a free account at metered.ca and copy your TURN username, password and host.
2. In the app console: `setWheelTurn([{urls:["turn:HOST:80","turn:HOST:443?transport=tcp","turns:HOST:443?transport=tcp"],username:"USER",credential:"PASS"}])`
3. Do this on every phone, or put the same list into `TURN_SERVERS` in the HTML.

## 3. Real-user test (20 people, 2 days)
Use at least 2 networks (MTN, Airtel, Glo, Wi-Fi) and 2 phone brands. Check each:
- Message arrives with the app closed (push), and tapping opens that chat
- Voice and video call between two different networks, 5 minutes each
- Send photo, video, voice note, location; delete for everyone
- Post in Discover, play a video full screen
- Poor network: switch airplane mode on and off mid-chat
Write down what failed, the phone model and the network, and send it to me.

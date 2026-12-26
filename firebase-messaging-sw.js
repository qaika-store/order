// Qaika Store — Firebase Cloud Messaging service worker.
// File ini WAJIB diupload sejajar index.html di root repo GitHub order
// (qaika-store/order), namanya persis: firebase-messaging-sw.js
// Config di bawah config PUBLIK web Firebase (aman tampil di web).
// Rahasianya cuma service account JSON di secret Supabase, bukan di sini.
//
// Config publik project Firebase qaika-store, sama persis dengan
// FCM_CONFIG di index.html (sudah tertanam 26 Des 2026).
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyCILa_A-mw4Gg1ppZGR8twFvp_51TET7gU",
  authDomain: "qaika-store.firebaseapp.com",
  projectId: "qaika-store",
  storageBucket: "qaika-store.firebasestorage.app",
  messagingSenderId: "1052370445280",
  appId: "1:1052370445280:web:07d455478b5300b889c185"
});

var messaging = firebase.messaging();
var ICON = "data:image/svg+xml," + encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'>"
  + "<rect width='100' height='100' rx='24' fill='#7c1622'/>"
  + "<g fill='#ffffff'>"
  + "<ellipse cx='50' cy='33.6' rx='9' ry='13.2'/>"
  + "<ellipse cx='50' cy='66.4' rx='9' ry='13.2'/>"
  + "<ellipse cx='33.6' cy='50' rx='13.2' ry='9'/>"
  + "<ellipse cx='66.4' cy='50' rx='13.2' ry='9'/>"
  + "</g><circle cx='50' cy='50' r='13' fill='#7d8a55'/>"
  + "<text x='50' y='56' font-family='Arial,sans-serif' font-size='17'"
  + " font-weight='900' fill='#ffffff' text-anchor='middle'>A</text></svg>");
// Badge status bar Android hanya membaca bentuk (alpha), jadi wajib
// siluet putih transparan — ikon opak full-color tampil kotak putih.
var BADGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABiElEQVR42u3dy5KCMBBGYcL7vzNuZjeXQk1PX/zO2iqgT/4WTIjHAQAA8Imsrid+Xdf17WLWWgQkFL6ziHNa8Z/5HAEBxe8moVUCJnJOHP2dUnBOLX4XCVoQAQSMbT8d2pAEEEDA6PZTvQ1JAAEEgAACQAABIIAAEEBACXavbKi6UkICCCCgLLvaRuWFWhJAAAGlebd9VF8nKgHZA6zyye2cRqyahJVRrDvFiJjD3X3cHVJX9gj96SIiJ9CjjveqjJXZFn67iCnH2C6g04sPXe7elsLnijgVP/dO7lT8XAkexKo+CRv9/5MCCaiaABBAABIFdNz4ouMDmQRUbkFSEDv6byWAhLjiH4dfQ9MK/9J3QHQa1hcTjnH7sxGP1++erBmxYBnmhAMERGBVxAARFmahtwA7ZoEAAprfBdkxCwQQkNw27JgFAggAAQSAAAJAAAEggIA/sGMWCCBgSBuyYxYIICCpfViYlSihw7sNWhABMaO5y5s9rRJwew+eRq9V+U95AADwmTwAAmXAtdTP8WIAAAAASUVORK5CYII=";

// Pesan dari server sengaja data-only (tanpa field notification),
// jadi yang menampilkan notifikasi selalu kode ini, tidak dobel.
messaging.onBackgroundMessage(function (payload) {
  var d = (payload && payload.data) || {};
  var badge = parseInt(d.badge, 10);
  if (self.navigator && self.navigator.setAppBadge && badge > 0) {
    self.navigator.setAppBadge(badge).catch(function () {});
  }
  return self.registration.showNotification(d.title || "Qaika Admin", {
    body: d.body || "Ada order / chat baru di Qaika Store.",
    icon: ICON,
    badge: BADGE,
    tag: (d.type || "order") + "-" + (d.code || d.thread || "qaika"),
    renotify: true,
    vibrate: [150, 70, 150],
    data: { url: d.url || "./?admin=1", code: d.code || "", type: d.type || "order", thread: d.thread || "" }
  });
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var target = (event.notification.data && event.notification.data.url) || "./?admin=1";
  var url = new URL(target, self.registration.scope).href;
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].url.indexOf(self.registration.scope) === 0 && "focus" in list[i]) {
          if ("navigate" in list[i]) list[i].navigate(url).catch(function () {});
          return list[i].focus();
        }
      }
      return clients.openWindow(url);
    })
  );
});

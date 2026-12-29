// ================================================================
// Entretien PWA — Service Worker
// - Pages : réseau d'abord (secours : cache)
// - Fichiers versionnés (?v=…), polices, icônes : cache d'abord
// - Rappels : notification push (serveur) et synchro périodique (Android)
// Change VERSION à chaque déploiement (et les ?v= dans index.html).
// ================================================================

const VERSION = "3.0.1";
importScripts(`./core.js?v=${VERSION}`);
const C = self.EntretienCore;

const CACHE = `entretien-v${VERSION}`;
const SHELL = [
  "./",
  "./index.html",
  `./app.js?v=${VERSION}`,
  `./core.js?v=${VERSION}`,
  "./manifest.json",
  "./fonts/barlow-latin-400-normal.woff2",
  "./fonts/barlow-latin-600-normal.woff2",
  "./fonts/barlow-latin-700-normal.woff2",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/badge-96.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("entretien-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    fetch(req).then(r => { clearTimeout(t); resolve(r); }, e => { clearTimeout(t); reject(e); });
  });
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetchWithTimeout(req, 4000);
        if (res.ok) cache.put("./index.html", res.clone());
        return res;
      } catch {
        return (await cache.match("./index.html")) || (await cache.match("./")) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.type === "basic") cache.put(req, res.clone());
    return res;
  })());
});

// ── Rappels ───────────────────────────────────────────────────────
async function hasVisibleClient() {
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return list.some(c => c.visibilityState === "visible");
}

async function remind({ fromPush = false } = {}) {
  let db = null;
  try {
    db = await C.openDB({ create: false });
    let due = [], meta = {};
    if (db) {
      const all = await C.readAll(db, ["items", "checks", "meta"]);
      meta = Object.fromEntries(all.meta.map(m => [m.key, m.value]));
      due = C.statusList(all.items, all.checks).filter(r => r.st.isDue);
    }
    const settings = { ...C.DEFAULT_SETTINGS, ...(meta.settings || {}) };
    const todayYMD = C.toYMD(C.today());

    try {
      if (self.navigator.setAppBadge) {
        if (due.length) await self.navigator.setAppBadge(due.length);
        else await self.navigator.clearAppBadge();
      }
    } catch { /* pastille non permise */ }

    // Synchro périodique : au plus un rappel par jour, après l'heure choisie,
    // et seulement si l'app n'est pas déjà à l'écran.
    if (!fromPush) {
      if (!due.length || meta.lastNotify === todayYMD) return;
      if (new Date().getHours() < Number(settings.hour)) return;
      if (await hasVisibleClient()) return;
    }

    // Un push doit toujours afficher quelque chose (exigence de Safari).
    const { title, body } = due.length
      ? C.reminderText(due)
      : { title: "Entretien", body: "Tout est à jour, rien à faire aujourd'hui." };

    await self.registration.showNotification(title, {
      body,
      tag: "entretien-rappel",
      renotify: true,
      lang: "fr",
      icon: "icons/icon-192.png",
      badge: "icons/badge-96.png",
      data: { url: "./index.html#taches" },
    });
    if (db && due.length) await C.putMeta(db, "lastNotify", todayYMD).catch(() => {});
  } finally {
    if (db) db.close();
  }
}

self.addEventListener("push", event => {
  event.waitUntil(remind({ fromPush: true }).catch(() =>
    self.registration.showNotification("Entretien", { body: "Ouvre l'app pour voir les tâches à faire.", tag: "entretien-rappel" })
  ));
});

self.addEventListener("periodicsync", event => {
  if (event.tag === "entretien-rappel") event.waitUntil(remind().catch(() => {}));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = list.find(c => c.url.startsWith(self.registration.scope));
    if (open) return open.focus();
    return self.clients.openWindow(event.notification.data?.url || "./");
  })());
});

// Si le navigateur renouvelle l'abonnement push, on prévient le serveur.
self.addEventListener("pushsubscriptionchange", event => {
  event.waitUntil((async () => {
    const db = await C.openDB({ create: false });
    if (!db) return;
    try {
      const all = await C.readAll(db, ["items", "checks", "meta"]);
      const meta = Object.fromEntries(all.meta.map(m => [m.key, m.value]));
      const settings = { ...C.DEFAULT_SETTINGS, ...(meta.settings || {}) };
      if (!settings.pushUrl) return;
      const { publicKey } = await (await fetch(settings.pushUrl + "/cle")).json();
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((publicKey.length + 3) % 4)), c => c.charCodeAt(0));
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const rows = C.statusList(all.items, all.checks);
      await fetch(settings.pushUrl + "/abonnement", {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          subscription: sub.toJSON(),
          tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
          hour: Number(settings.hour),
          next: rows.length ? rows[0].st.dueYMD : null,
          old: event.oldSubscription?.endpoint || null,
        }),
      });
    } finally {
      db.close();
    }
  })());
});

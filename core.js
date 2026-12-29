/* ================================================================
   Entretien — logique partagée entre la page et le service worker
   (dates, base de données, calcul des échéances, texte des rappels)
   ================================================================ */
(function (root) {
  "use strict";

  const DB_NAME = "EntretienDB";
  const DB_VER = 2;

  // ── Dates (calcul par jours de calendrier : insensible aux changements d'heure)
  const pad2 = n => String(n).padStart(2, "0");
  const toYMD = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const fromYMD = s => { const [y, m, d] = String(s).split("-").map(Number); return new Date(y, m - 1, d); };
  const dayStart = x => { const d = new Date(x); d.setHours(0, 0, 0, 0); return d; };
  const today = () => dayStart(Date.now());
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + (Number(n) || 0));
  const dayNum = d => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
  const daysBetween = (a, b) => dayNum(b) - dayNum(a);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ── IndexedDB
  function upgrade(db) {
    const make = (name, keyPath, indexes) => {
      if (db.objectStoreNames.contains(name)) return null;
      const s = db.createObjectStore(name, { keyPath });
      indexes.forEach(([n, k]) => s.createIndex(n, k, { unique: false }));
      return s;
    };
    make("items", "id", [["by_desc", "description"]]);
    make("checks", "id", [["by_item", "itemId"], ["by_ts", "dateCheck"]]);
    make("alerts", "id", [["by_item", "itemId"], ["by_dueKey", "dueKey"], ["by_ts", "dateAlert"]]);
    make("postpones", "id", [["by_item", "itemId"], ["by_ts", "datePostpone"]]);
    const meta = make("meta", "key", []);
    if (meta) meta.put({ key: "seed", value: 1 });
  }

  // La page ouvre avec la version (et crée/migre les tables).
  // Le service worker ouvre sans version : il ne fait que lire.
  function openDB({ create = true } = {}) {
    return new Promise((resolve, reject) => {
      const req = create ? indexedDB.open(DB_NAME, DB_VER) : indexedDB.open(DB_NAME);
      req.onupgradeneeded = () => { if (create) upgrade(req.result); };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        if (!create && !db.objectStoreNames.contains("items")) { db.close(); resolve(null); return; }
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("Base de données bloquée par un autre onglet."));
    });
  }

  function readAll(db, names = ["items", "checks", "alerts", "postpones", "meta"]) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(names, "readonly");
      const out = {};
      names.forEach(n => {
        const r = t.objectStore(n).getAll();
        r.onsuccess = () => { out[n] = r.result || []; };
      });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
    });
  }

  function putMeta(db, key, value) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(["meta"], "readwrite");
      t.objectStore("meta").put({ key, value });
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  }

  // ── Échéances
  function lastChecksByItem(checks) {
    const last = new Map(), count = new Map();
    for (const c of checks) {
      count.set(c.itemId, (count.get(c.itemId) || 0) + 1);
      if (!last.has(c.itemId) || c.dateCheck > last.get(c.itemId)) last.set(c.itemId, c.dateCheck);
    }
    return { last, count };
  }

  function computeStatus(item, lastTs, now = today()) {
    const ref = lastTs != null ? dayStart(lastTs) : fromYMD(item.dateDebut);
    const interval = Math.max(1, Number(item.intervalJours) || 1);
    const postponed = Math.max(0, Number(item.postponedDays) || 0);
    const span = interval + postponed;
    const due = addDays(ref, span);
    const daysLeft = daysBetween(now, due);
    const elapsed = daysBetween(ref, now);
    return {
      ref, refYMD: toYMD(ref), lastTs,
      due, dueYMD: toYMD(due),
      daysLeft,
      isDue: daysLeft <= 0,
      daysLate: Math.max(0, -daysLeft),
      remaining: clamp(1 - elapsed / span, 0, 1),
      span, interval, postponed,
    };
  }

  function statusList(items, checks, now = today()) {
    const { last, count } = lastChecksByItem(checks);
    return items
      .map(item => ({ item, st: computeStatus(item, last.get(item.id) ?? null, now), count: count.get(item.id) || 0 }))
      .sort((a, b) => a.st.due - b.st.due || a.item.description.localeCompare(b.item.description, "fr"));
  }

  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

  function reminderText(dueRows) {
    const n = dueRows.length;
    const title = n === 1 ? `À faire : ${dueRows[0].item.description}` : `${n} entretiens à faire`;
    const lines = dueRows.slice(0, 5).map(r => {
      const late = r.st.daysLate;
      return `${r.item.description} — ${late === 0 ? "aujourd'hui" : "en retard de " + plural(late, "jour", "jours")}`;
    });
    if (n > 5) lines.push(`et ${n - 5} autre${n - 5 > 1 ? "s" : ""}`);
    return { title, body: n === 1 ? lines[0].split(" — ")[1].replace(/^./, c => c.toUpperCase()) : lines.join("\n") };
  }

  // hour2 = -1 : pas de deuxième rappel.
  const reminderHours = s => [...new Set([Number(s.hour), Number(s.hour2)])].filter(h => Number.isInteger(h) && h >= 0 && h <= 23).sort((a, b) => a - b);
  // Rappel en cours à ce moment de la journée (ex. « 2026-12-29T18 »), ou null s'il est trop tôt.
  const reminderSlot = (s, now = new Date()) => {
    const h = reminderHours(s).filter(x => x <= now.getHours()).pop();
    return h === undefined ? null : `${toYMD(now)}T${pad2(h)}`;
  };

  const DEFAULT_SETTINGS = { hour: 8, hour2: 18, pushUrl: "", lastExport: 0 };

  root.EntretienCore = {
    DB_NAME, DB_VER, DEFAULT_SETTINGS, reminderHours, reminderSlot,
    pad2, toYMD, fromYMD, dayStart, today, addDays, daysBetween, clamp, plural,
    openDB, readAll, putMeta,
    lastChecksByItem, computeStatus, statusList, reminderText,
  };
})(typeof self !== "undefined" ? self : this);

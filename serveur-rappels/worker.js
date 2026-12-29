/**
 * Entretien — serveur de rappels
 * Cloudflare Workers (plan gratuit). Un seul fichier, aucune dépendance.
 *
 * À configurer dans le tableau de bord Cloudflare :
 *   - Liaison KV nommée  RAPPELS
 *   - Déclencheur Cron   0 * * * *   (toutes les heures)
 *   - (facultatif) Variable CONTACT = "mailto:ton@courriel.com"
 *
 * Ce que le serveur garde : l'adresse d'abonnement push du téléphone,
 * son fuseau horaire, les heures de rappel et la prochaine date d'échéance.
 * Aucun nom de tâche. Le téléphone affiche lui-même la liste à jour
 * quand il reçoit le signal.
 */

const enc = new TextEncoder();
const b64u = buf => {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json;charset=UTF-8", ...CORS } });

// ── Clés VAPID : créées automatiquement au premier appel, puis gardées dans KV
let vapidCache = null;
async function vapidKeys(env) {
  if (vapidCache) return vapidCache;
  let stored = await env.RAPPELS.get("vapid", "json");
  if (!stored) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    stored = {
      priv: await crypto.subtle.exportKey("jwk", kp.privateKey),
      pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)),
    };
    await env.RAPPELS.put("vapid", JSON.stringify(stored));
  }
  const key = await crypto.subtle.importKey("jwk", stored.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  vapidCache = { key, pub: stored.pub };
  return vapidCache;
}

const contact = env => (env.CONTACT && /^(mailto:|https:)/.test(env.CONTACT) ? env.CONTACT : "mailto:rappels@example.com");

// Push sans contenu : le téléphone se réveille et calcule lui-même quoi afficher.
async function sendPush(endpoint, vapid, sub) {
  const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub,
  })));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.key, enc.encode(unsigned));
  return fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `vapid t=${unsigned}.${b64u(sig)}, k=${vapid.pub}`, TTL: "86400", Urgency: "high" },
    body: "",
  });
}

async function keyFor(endpoint) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(endpoint));
  return "sub:" + [...new Uint8Array(h)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

function validTz(tz) {
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return typeof tz === "string"; } catch { return false; }
}

function localNow(now, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(now).map(x => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

// ── Toutes les heures : un rappel par téléphone à chaque heure choisie,
//    tant que la prochaine échéance est atteinte ou dépassée.
const cleanHours = body => {
  const list = Array.isArray(body.hours) ? body.hours : [body.hour];
  const ok = [...new Set(list)].filter(h => Number.isInteger(h) && h >= 0 && h <= 23).sort((a, b) => a - b).slice(0, 4);
  return ok.length ? ok : [8];
};
const slotKey = (date, h) => `${date}T${String(h).padStart(2, "0")}`;

export async function runReminders(env, now = new Date()) {
  const vapid = await vapidKeys(env);
  const report = { checked: 0, sent: 0, removed: 0, failed: 0 };
  await env.RAPPELS.put("cron", now.toISOString()).catch(() => {});
  let cursor;
  do {
    const page = await env.RAPPELS.list({ prefix: "sub:", cursor });
    for (const k of page.keys) {
      const rec = k.metadata;
      if (!rec?.endpoint) continue;
      report.checked++;
      const { date, hour } = localNow(now, rec.tz);
      const h = (rec.hours || [rec.hour]).filter(x => x <= hour).pop();
      if (!rec.next || rec.next > date || h === undefined) continue;
      const slot = slotKey(date, h);
      const done = rec.lastSlot || (rec.lastSent ? slotKey(rec.lastSent, rec.hour) : "");
      if (done >= slot) continue;
      // Un envoi en erreur ne doit pas empêcher les autres téléphones de recevoir le leur.
      try {
        const res = await sendPush(rec.endpoint, vapid, contact(env));
        if (res.status === 404 || res.status === 410) { await env.RAPPELS.delete(k.name); report.removed++; continue; }
        if (!res.ok) {
          report.failed++;
          console.log("Push refusé", res.status, await res.text().catch(() => ""));
          if (rec.err !== res.status) await env.RAPPELS.put(k.name, "1", { metadata: { ...rec, err: res.status } });
          continue;
        }
        await env.RAPPELS.put(k.name, "1", { metadata: { ...rec, lastSent: date, lastSlot: slot, err: 0 } });
        report.sent++;
      } catch (e) { report.failed++; console.log("Envoi impossible", String(e?.message || e)); }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return report;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!env.RAPPELS) return json({ error: "Liaison KV « RAPPELS » manquante : ajoute-la dans les réglages du Worker." }, 500);
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/") return json({ ok: true, service: "Entretien : serveur de rappels" });
      if (req.method === "GET" && url.pathname === "/cle") return json({ publicKey: (await vapidKeys(env)).pub });
      if (req.method !== "POST") return json({ error: "introuvable" }, 404);

      const body = await req.json().catch(() => null);
      if (!body) return json({ error: "JSON invalide" }, 400);

      if (url.pathname === "/abonnement") {
        const endpoint = body.subscription?.endpoint;
        if (typeof endpoint !== "string" || !/^https:\/\//.test(endpoint) || endpoint.length > 700) return json({ error: "abonnement invalide" }, 400);
        const id = await keyFor(endpoint);
        const prev = (await env.RAPPELS.getWithMetadata(id)).metadata;
        const rec = {
          endpoint,
          tz: validTz(body.tz) ? body.tz : "America/Toronto",
          hour: cleanHours(body)[0],
          hours: cleanHours(body),
          next: /^\d{4}-\d{2}-\d{2}$/.test(body.next || "") ? body.next : null,
          lastSent: prev?.lastSent || null,
          lastSlot: prev?.lastSlot || (prev?.lastSent ? slotKey(prev.lastSent, prev.hour) : null),
        };
        await env.RAPPELS.put(id, "1", { metadata: rec });
        if (typeof body.old === "string" && body.old !== endpoint) await env.RAPPELS.delete(await keyFor(body.old));
        return json({ ok: true });
      }

      if (url.pathname === "/desabonnement") {
        if (typeof body.endpoint === "string") await env.RAPPELS.delete(await keyFor(body.endpoint));
        return json({ ok: true });
      }

      // État vu par le serveur, pour l'affichage dans les réglages de l'app.
      if (url.pathname === "/etat") {
        if (typeof body.endpoint !== "string") return json({ error: "abonnement manquant" }, 400);
        const rec = (await env.RAPPELS.getWithMetadata(await keyFor(body.endpoint))).metadata;
        const cron = await env.RAPPELS.get("cron");
        if (!rec) return json({ connu: false, cron });
        return json({ connu: true, next: rec.next, hour: rec.hour, hours: rec.hours || [rec.hour], lastSent: rec.lastSlot ? rec.lastSlot.replace("T", " à ") + " h" : rec.lastSent, err: rec.err || 0, cron });
      }

      if (url.pathname === "/test") {
        if (typeof body.endpoint !== "string") return json({ error: "abonnement manquant" }, 400);
        const id = await keyFor(body.endpoint);
        const rec = (await env.RAPPELS.getWithMetadata(id)).metadata;
        if (!rec) return json({ error: "abonnement inconnu : touche Reconnecter dans l'app" }, 404);
        const res = await sendPush(rec.endpoint, await vapidKeys(env), contact(env));
        if (res.status === 404 || res.status === 410) { await env.RAPPELS.delete(id); return json({ error: "abonnement expiré" }, 410); }
        if (!res.ok) return json({ error: `service push : ${res.status} ${await res.text().catch(() => "")}` }, 502);
        return json({ ok: true });
      }

      return json({ error: "introuvable" }, 404);
    } catch (e) {
      return json({ error: String(e?.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminders(env));
  },
};

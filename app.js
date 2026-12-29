/* ================================================================
   Entretien — application (page)
   Les données sont chargées une fois en mémoire ; chaque changement
   est écrit dans IndexedDB en une seule transaction.
   ================================================================ */
(() => {
  "use strict";
  const C = self.EntretienCore;
  const { toYMD, fromYMD, dayStart, today, addDays, daysBetween, plural } = C;
  const APP_VERSION = "3.1.0";

  // ── Utilitaires ─────────────────────────────────────────────────
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
  const norm = s => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sameYear = d => new Date(d).getFullYear() === new Date().getFullYear();
  const fmt = (d, o) => new Date(d).toLocaleDateString("fr-CA", o);
  const fmtShort = d => fmt(d, sameYear(d) ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  const fmtDay = d => fmt(d, sameYear(d) ? { weekday: "short", day: "numeric", month: "short" } : { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const fmtLong = d => fmt(d, sameYear(d) ? { weekday: "long", day: "numeric", month: "long" } : { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const fmtDT = ts => new Date(ts).toLocaleString("fr-CA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const hasNotif = "Notification" in window && "serviceWorker" in navigator;
  const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window;

  function ago(ts) {
    const n = daysBetween(dayStart(ts), today());
    return n <= 0 ? "aujourd'hui" : n === 1 ? "hier" : `il y a ${n} jours`;
  }
  function intervalText(n) {
    n = Number(n);
    if (n === 1) return "Chaque jour";
    if (n === 7) return "Chaque semaine";
    if (n === 90) return "Aux 3 mois";
    if (n === 182 || n === 183) return "Aux 6 mois";
    if (n === 365) return "Chaque année";
    if (n % 365 === 0) return `Aux ${n / 365} ans`;
    if (n % 7 === 0 && n <= 84) return `Aux ${n / 7} semaines`;
    return `Aux ${n} jours`;
  }
  function whenText(st) {
    const d = st.daysLeft;
    if (d < 0) return `En retard de ${plural(-d, "jour", "jours")}`;
    if (d === 0) return "Aujourd'hui";
    if (d === 1) return "Demain";
    if (d <= 30) return `Dans ${d} jours`;
    return `Le ${fmtShort(st.due)}`;
  }
  function relText(st) {
    const d = st.daysLeft;
    if (d < 0) return `en retard de ${plural(-d, "jour", "jours")}`;
    return d === 0 ? "aujourd'hui" : d === 1 ? "demain" : `dans ${d} jours`;
  }
  function stateOf(st) {
    if (st.daysLeft <= 0) return "late";
    const soon = Math.max(1, Math.min(7, Math.round(st.span * 0.2)));
    return st.daysLeft <= soon ? "soon" : "ok";
  }

  // ── État ────────────────────────────────────────────────────────
  const S = { items: [], checks: [], alerts: [], postpones: [], seed: 1, settings: { ...C.DEFAULT_SETTINGS } };
  let db = null;
  let rows = [];
  let alertKeys = new Set();
  let view = "taches";
  let persisted = false;
  let periodicState = "unknown";
  let deferredPrompt = null;

  const getItem = id => S.items.find(i => String(i.id) === String(id));
  const rowById = id => rows.find(r => String(r.item.id) === String(id));
  const nextId = () => S.seed++;
  const maxId = () => [S.items, S.checks, S.alerts, S.postpones].flat().reduce((m, x) => Math.max(m, Number(x.id) || 0), 0);

  async function load() {
    try {
      db = await C.openDB();
      const all = await C.readAll(db);
      S.items = all.items; S.checks = all.checks; S.alerts = all.alerts; S.postpones = all.postpones;
      const meta = Object.fromEntries(all.meta.map(m => [m.key, m.value]));
      S.settings = { ...C.DEFAULT_SETTINGS, ...(meta.settings || {}) };
      S.seed = Math.max(Number(meta.seed) || 1, maxId() + 1);
    } catch (e) {
      console.error(e);
      db = null;
      const w = $("#storageWarn");
      w.textContent = "Le stockage n'est pas disponible ici : les changements seront perdus à la fermeture de la page.";
      w.classList.remove("hidden");
    }
    alertKeys = new Set([...S.alerts.map(a => a.dueKey), ...(S.settings.alertIgnore || [])]);
  }

  function persist(ops) {
    if (!db) return Promise.resolve();
    const names = [...new Set(ops.map(o => o.store).concat("meta"))];
    return new Promise((resolve, reject) => {
      const t = db.transaction(names, "readwrite");
      for (const o of ops) {
        const s = t.objectStore(o.store);
        if (o.clear) s.clear();
        else if (o.del != null) s.delete(o.del);
        else s.put(o.value);
      }
      t.objectStore("meta").put({ key: "seed", value: S.seed });
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error("transaction annulée"));
    });
  }
  async function commit(ops) {
    try { await persist(ops); }
    catch (e) { console.error(e); snack("L'enregistrement a échoué : " + (e?.message || e)); }
    refresh();
  }
  const saveSettings = () => persist([{ store: "meta", value: { key: "settings", value: S.settings } }]).catch(console.error);

  // ── Rafraîchissement général ───────────────────────────────────
  let renderedDay = "";
  function refresh() {
    rows = C.statusList(S.items, S.checks);
    renderedDay = toYMD(today());
    logAlerts();
    renderTasks();
    if (view === "journal") renderJournal();
    if (view === "reglages") renderSettings();
    updateBadge();
    schedulePushSync();
  }

  // Note dans le journal le moment où une tâche arrive à échéance.
  function logAlerts() {
    const now = Date.now(), ops = [];
    for (const r of rows) {
      if (!r.st.isDue) continue;
      const key = `${r.item.id}|${r.st.dueYMD}`;
      if (alertKeys.has(key)) continue;
      const a = { id: nextId(), itemId: r.item.id, dueKey: key, dueDateYMD: r.st.dueYMD, dateAlert: now };
      S.alerts.push(a); alertKeys.add(key); ops.push({ store: "alerts", value: a });
    }
    if (ops.length) persist(ops).catch(console.error);
  }

  // ── Vue Tâches ──────────────────────────────────────────────────
  const CIRC = 2 * Math.PI * 20;
  function gauge(frac, num) {
    const dash = (Math.max(0, Math.min(1, frac)) * CIRC).toFixed(2);
    const label = num > 999 ? "999+" : String(num);
    return `<span class="gauge" aria-hidden="true"><svg viewBox="0 0 48 48">` +
      `<circle class="face" cx="24" cy="24" r="22"/><circle class="track" cx="24" cy="24" r="20"/>` +
      `<circle class="arc" cx="24" cy="24" r="20" stroke-dasharray="${dash} ${CIRC.toFixed(2)}"/></svg>` +
      `<span class="num${label.length > 2 ? " small" : ""}">${label}</span></span>`;
  }
  function metaText({ st }) {
    const freq = intervalText(st.interval);
    return st.lastTs != null ? `${freq}, fait le ${fmtShort(st.lastTs)}` : `${freq}, à partir du ${fmtShort(st.ref)}`;
  }
  function taskRow(r) {
    const { item, st } = r;
    const state = stateOf(st);
    const when = whenText(st);
    const tag = st.postponed ? `<span class="tag">Reporté de ${plural(st.postponed, "jour", "jours")}</span>` : "";
    const note = item.note ? `<span class="task-note">${esc(item.note)}</span>` : "";
    return `<li class="task st-${state}" data-id="${esc(item.id)}">
      <button type="button" class="task-main" data-act="open" aria-label="${esc(item.description)} : ${esc(when)}">
        ${gauge(state === "late" ? 1 : st.remaining, state === "late" ? st.daysLate : st.daysLeft)}
        <span class="task-text">
          <span class="task-title">${esc(item.description)}</span>
          <span class="task-when">${esc(when)}</span>${tag}
          <span class="task-meta">${esc(metaText(r))}</span>
          ${note}
        </span>
      </button>
      <button type="button" class="done-btn" data-act="done" aria-label="Marquer « ${esc(item.description)} » comme fait"><svg class="i" aria-hidden="true"><use href="#i-check"/></svg>Fait</button>
    </li>`;
  }

  function renderTasks() {
    $("#todayLabel").textContent = capital(fmtLong(today()));
    const due = rows.filter(r => r.st.isDue);
    const hl = $("#headline"), sub = $("#subline");
    if (!rows.length) {
      hl.textContent = "Aucune tâche";
      sub.textContent = "Ajoute les entretiens à suivre : maison, auto, appareils.";
    } else if (due.length) {
      hl.textContent = `${plural(due.length, "tâche", "tâches")} à faire`;
      const f = due[0];
      sub.textContent = f.st.daysLate
        ? `La plus en retard : ${f.item.description} (${plural(f.st.daysLate, "jour", "jours")})`
        : `Prévu aujourd'hui : ${f.item.description}`;
    } else {
      hl.textContent = "Tout est à jour";
      sub.textContent = `Prochaine : ${rows[0].item.description}, ${whenText(rows[0].st).toLowerCase()}`;
    }
    hl.classList.toggle("is-late", due.some(r => r.st.daysLate > 0));

    const qRaw = $("#search").value.trim();
    const q = norm(qRaw);
    $("#searchWrap").classList.toggle("hidden", rows.length < 6 && !q);
    const list = q ? rows.filter(r => norm(`${r.item.description} ${r.item.note || ""}`).includes(q)) : rows;

    const groups = [
      { cls: "late", title: "À faire", rows: list.filter(r => r.st.daysLeft <= 0) },
      { cls: "", title: "Dans les 7 prochains jours", rows: list.filter(r => r.st.daysLeft > 0 && r.st.daysLeft <= 7) },
      { cls: "", title: "Plus tard", rows: list.filter(r => r.st.daysLeft > 7) },
    ];
    let html = "";
    if (!rows.length) {
      html = `<div class="empty"><p>Par exemple « Changer le filtre de la fournaise » aux 3 mois, ou « Tester les détecteurs de fumée » chaque mois.</p>
        <button type="button" class="btn primary" data-act="add">Ajouter une tâche</button></div>`;
    } else if (!list.length) {
      html = `<p class="empty">Aucune tâche ne correspond à « ${esc(qRaw)} ».</p>`;
    }
    for (const g of groups) {
      if (!g.rows.length) continue;
      html += `<h2 class="section-title ${g.cls}"><span>${g.title}</span><span>${g.rows.length}</span></h2>
        <ul class="list">${g.rows.map(taskRow).join("")}</ul>`;
    }
    $("#taskSections").innerHTML = html;
  }

  const busy = new Set();
  $("#taskSections").addEventListener("click", async e => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "add") return openEdit(null);
    const li = btn.closest(".task");
    const id = li?.dataset.id;
    if (btn.dataset.act === "open") return openTask(id);
    if (btn.dataset.act === "done") {
      if (busy.has(id)) return;
      busy.add(id);
      if (!reducedMotion()) {
        li.className = "task is-done";
        li.querySelector(".arc").setAttribute("stroke-dasharray", `${CIRC} ${CIRC}`);
        li.querySelector(".num").innerHTML = `<svg class="i" aria-hidden="true"><use href="#i-check"/></svg>`;
        await sleep(450);
      }
      busy.delete(id);
      markDone(id, Date.now());
    }
  });
  $("#search").addEventListener("input", renderTasks);
  $("#btnAdd").addEventListener("click", () => openEdit(null));

  function markDone(id, ts) {
    const item = getItem(id);
    if (!item) return;
    const last = S.checks.reduce((m, c) => c.itemId === item.id ? Math.max(m, c.dateCheck) : m, -Infinity);
    const prevPostponed = item.postponedDays || 0;
    const check = { id: nextId(), itemId: item.id, dateCheck: ts };
    S.checks.push(check);
    const ops = [{ store: "checks", value: check }];
    if (ts >= last && prevPostponed) { item.postponedDays = 0; ops.push({ store: "items", value: item }); }
    commit(ops);
    snack(`« ${item.description} » est fait.`, "Annuler", () => {
      S.checks = S.checks.filter(c => c !== check);
      const undo = [{ store: "checks", del: check.id }];
      if ((item.postponedDays || 0) !== prevPostponed) { item.postponedDays = prevPostponed; undo.push({ store: "items", value: item }); }
      commit(undo);
      snack("Annulé.");
    });
  }

  // ── Feuilles (dialogues) + bouton Retour d'Android ─────────────
  const stack = [];
  let pendingBack = false;
  function openSheet(dlg) {
    if (!dlg.open) { dlg.showModal(); stack.push(dlg); }
    if (!history.state?.sheet) history.pushState({ sheet: true }, "");
  }
  const closeSheet = dlg => { if (dlg?.open) dlg.close(); };
  const swapSheet = (from, to) => { closeSheet(from); openSheet(to); };
  $$("dialog.sheet").forEach(dlg => {
    dlg.addEventListener("close", () => {
      const i = stack.indexOf(dlg);
      if (i >= 0) stack.splice(i, 1);
      setTimeout(() => {
        if (!stack.length && history.state?.sheet) { pendingBack = true; history.back(); }
      }, 0);
    });
    dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
    dlg.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => dlg.close()));
  });
  window.addEventListener("popstate", () => {
    if (pendingBack) { pendingBack = false; return; }
    const top = stack[stack.length - 1];
    if (!top) return;
    const remaining = stack.length - 1;
    top.close();
    if (remaining > 0) history.pushState({ sheet: true }, "");
  });

  function fieldError(input, msg) {
    input.setCustomValidity(msg);
    input.reportValidity();
    input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
  }

  function ask({ title, text = "", ok = "OK", danger = false }) {
    const dlg = $("#dlgConfirm"), form = $("#confirmForm"), okBtn = $("#confirmOk");
    $("#confirmTitle").textContent = title;
    $("#confirmText").textContent = text;
    okBtn.textContent = ok;
    okBtn.classList.toggle("danger-fill", danger);
    let result = false;
    const onSubmit = e => { e.preventDefault(); result = true; dlg.close(); };
    form.addEventListener("submit", onSubmit);
    openSheet(dlg);
    return new Promise(resolve => {
      dlg.addEventListener("close", () => { form.removeEventListener("submit", onSubmit); resolve(result); }, { once: true });
    });
  }

  // ── Fiche d'une tâche ───────────────────────────────────────────
  const dlgTask = $("#dlgTask");
  let currentId = null;
  function openTask(id) {
    const r = rowById(id);
    if (!r) return;
    currentId = r.item.id;
    const { item, st, count } = r;
    $("#taskTitle").textContent = item.description;
    $("#taskNote").textContent = item.note || "";
    $("#taskNote").hidden = !item.note;
    const freq = intervalText(st.interval);
    const facts = [
      ["Échéance", capital(fmtDay(st.due)), ""],
      ["État", whenText(st), st.isDue ? "late" : ""],
      ["Fréquence", /jours/.test(freq) ? freq : `${freq} (${st.interval} jours)`, ""],
      ["Dernière fois", st.lastTs != null ? capital(fmtDay(st.lastTs)) : `Jamais (compté depuis le ${fmtShort(st.ref)})`, ""],
      ["Nombre de fois", count ? plural(count, "fois", "fois") : "Aucune", ""],
    ];
    if (st.postponed) facts.push(["Report en cours", `${plural(st.postponed, "jour", "jours")} de plus`, ""]);
    $("#taskFacts").innerHTML = facts.map(([k, v, cls]) => `<div><dt>${k}</dt><dd class="${cls}">${esc(v)}</dd></div>`).join("");
    openSheet(dlgTask);
  }
  $("#taskDone").addEventListener("click", () => { closeSheet(dlgTask); markDone(currentId, Date.now()); });
  $("#taskDoneAt").addEventListener("click", () => openDoneAt(dlgTask));
  $("#taskPostpone").addEventListener("click", () => openPostpone(dlgTask));
  $("#taskEdit").addEventListener("click", () => openEdit(getItem(currentId), dlgTask));
  $("#taskHistory").addEventListener("click", () => {
    jf.item = String(currentId);
    closeSheet(dlgTask);
    goTo("journal");
  });

  // ── Ajouter / modifier ──────────────────────────────────────────
  const dlgEdit = $("#dlgEdit");
  let editingId = null;
  function syncChips(sel, value) {
    $$(`${sel} .chip`).forEach(c => c.setAttribute("aria-pressed", String(Number(c.dataset.days) === Number(value))));
  }
  function openEdit(item, from) {
    editingId = item ? item.id : null;
    const hasChecks = !!item && S.checks.some(c => c.itemId === item.id);
    $("#editTitle").textContent = item ? "Modifier la tâche" : "Nouvelle tâche";
    $("#fDesc").value = item ? item.description : "";
    $("#fInt").value = item ? item.intervalJours : 30;
    $("#fStart").value = item ? item.dateDebut : toYMD(today());
    $("#fStartWrap").hidden = hasChecks;
    $("#fNote").value = item?.note || "";
    $("#btnDelete").hidden = !item;
    updateEditForm();
    from ? swapSheet(from, dlgEdit) : openSheet(dlgEdit);
    if (!item) setTimeout(() => $("#fDesc").focus(), 80);
  }
  function updateEditForm() {
    $("#descCount").textContent = `${$("#fDesc").value.length}/50`;
    const days = parseInt($("#fInt").value, 10);
    syncChips("#freqChips", days);
    const p = $("#editPreview");
    const start = $("#fStart").value;
    if (!(days >= 1) || !start) { p.textContent = "Indique la fréquence pour voir la prochaine échéance."; return; }
    const old = editingId != null ? getItem(editingId) : null;
    const last = old ? S.checks.reduce((m, c) => c.itemId === old.id ? Math.max(m, c.dateCheck) : m, -Infinity) : -Infinity;
    const st = C.computeStatus({ dateDebut: start, intervalJours: days, postponedDays: old?.postponedDays || 0 }, last > -Infinity ? last : null);
    p.innerHTML = `Prochaine échéance : <strong>${esc(capital(fmtLong(st.due)))}</strong> (${esc(relText(st))})`;
  }
  ["#fDesc", "#fInt", "#fStart"].forEach(s => $(s).addEventListener("input", updateEditForm));
  $("#freqChips").addEventListener("click", e => {
    const c = e.target.closest(".chip");
    if (!c) return;
    $("#fInt").value = c.dataset.days;
    updateEditForm();
  });
  $("#editForm").addEventListener("submit", e => {
    e.preventDefault();
    const description = $("#fDesc").value.trim();
    const intervalJours = parseInt($("#fInt").value, 10);
    const dateDebut = $("#fStart").value;
    const note = $("#fNote").value.trim();
    if (!description) return fieldError($("#fDesc"), "Écris le nom de la tâche.");
    if (!(intervalJours >= 1)) return fieldError($("#fInt"), "Indique un nombre de jours (1 ou plus).");
    if (!dateDebut) return fieldError($("#fStart"), "Choisis une date.");
    let item;
    if (editingId == null) {
      item = { id: nextId(), description, dateDebut, intervalJours, postponedDays: 0 };
      S.items.push(item);
    } else {
      item = getItem(editingId);
      if (!item) return closeSheet(dlgEdit);
      Object.assign(item, { description, dateDebut, intervalJours });
    }
    if (note) item.note = note; else delete item.note;
    const isNew = editingId == null;
    commit([{ store: "items", value: item }]);
    closeSheet(dlgEdit);
    snack(isNew ? "Tâche ajoutée." : "Modifications enregistrées.");
    if (isNew && !persisted && navigator.storage?.persist) navigator.storage.persist().then(p => { persisted = p; }).catch(() => {});
  });
  $("#btnDelete").addEventListener("click", async () => {
    const item = getItem(editingId);
    if (!item) return;
    const ok = await ask({ title: "Supprimer cette tâche ?", text: `« ${item.description} » et tout son historique seront supprimés.`, ok: "Supprimer", danger: true });
    if (!ok) return;
    const ops = [{ store: "items", del: item.id }];
    const drop = (arr, store) => arr.filter(x => {
      if (x.itemId !== item.id) return true;
      ops.push({ store, del: x.id });
      return false;
    });
    S.checks = drop(S.checks, "checks");
    S.alerts = drop(S.alerts, "alerts");
    S.postpones = drop(S.postpones, "postpones");
    S.items = S.items.filter(i => i !== item);
    commit(ops);
    closeSheet(dlgEdit);
    snack("Tâche supprimée.");
  });

  // ── Reporter ────────────────────────────────────────────────────
  const dlgPostpone = $("#dlgPostpone");
  function postponeBase(st) { return st.isDue ? today() : st.due; }
  function openPostpone(from) {
    const r = rowById(currentId);
    if (!r) return;
    $("#postponeName").textContent = `${r.item.description}, prévu ${r.st.daysLeft === 0 ? "aujourd'hui" : "le " + fmtDay(r.st.due)}.`;
    $("#postponeDays").value = 7;
    updatePostpone();
    swapSheet(from, dlgPostpone);
  }
  function updatePostpone() {
    const r = rowById(currentId);
    const days = parseInt($("#postponeDays").value, 10);
    syncChips("#postponeChips", days);
    if (!r || !(days >= 1)) { $("#postponePreview").textContent = ""; return; }
    const nd = addDays(postponeBase(r.st), days);
    $("#postponePreview").innerHTML = `Nouvelle échéance : <strong>${esc(capital(fmtLong(nd)))}</strong>` +
      (r.st.isDue ? " (compté à partir d'aujourd'hui)" : "");
  }
  $("#postponeDays").addEventListener("input", updatePostpone);
  $("#postponeChips").addEventListener("click", e => {
    const c = e.target.closest(".chip");
    if (!c) return;
    $("#postponeDays").value = c.dataset.days;
    updatePostpone();
  });
  $("#postponeForm").addEventListener("submit", e => {
    e.preventDefault();
    const r = rowById(currentId);
    const days = parseInt($("#postponeDays").value, 10);
    if (!r) return closeSheet(dlgPostpone);
    if (!(days >= 1)) return fieldError($("#postponeDays"), "Indique un nombre de jours (1 ou plus).");
    const newDue = addDays(postponeBase(r.st), days);
    const added = daysBetween(r.st.due, newDue);
    const item = r.item;
    item.postponedDays = (item.postponedDays || 0) + added;
    const log = { id: nextId(), itemId: item.id, datePostpone: Date.now(), days: added, previousDueDateYMD: r.st.dueYMD, newDueDateYMD: toYMD(newDue) };
    S.postpones.push(log);
    commit([{ store: "items", value: item }, { store: "postpones", value: log }]);
    closeSheet(dlgPostpone);
    snack(`Reporté au ${fmtShort(newDue)}.`);
  });

  // ── Fait un autre jour ──────────────────────────────────────────
  const dlgDoneAt = $("#dlgDoneAt");
  function openDoneAt(from) {
    const r = rowById(currentId);
    if (!r) return;
    $("#doneAtName").textContent = r.item.description;
    $("#doneAtDate").value = toYMD(addDays(today(), -1));
    $("#doneAtDate").max = toYMD(today());
    updateDoneAt();
    swapSheet(from, dlgDoneAt);
  }
  function updateDoneAt() {
    const r = rowById(currentId), v = $("#doneAtDate").value, p = $("#doneAtPreview");
    if (!r || !v) { p.textContent = ""; return; }
    const d = fromYMD(v);
    if (d > today()) { p.textContent = "Choisis une date passée ou aujourd'hui."; return; }
    if (r.st.lastTs != null && d < dayStart(r.st.lastTs)) {
      p.textContent = `Cette date est avant le dernier entretien (${fmtShort(r.st.lastTs)}) : elle sera ajoutée au journal sans changer l'échéance.`;
      return;
    }
    const st = C.computeStatus({ ...r.item, postponedDays: 0 }, d.getTime());
    p.innerHTML = `Prochaine échéance : <strong>${esc(capital(fmtLong(st.due)))}</strong> (${esc(relText(st))})`;
  }
  $("#doneAtDate").addEventListener("input", updateDoneAt);
  $("#doneAtForm").addEventListener("submit", e => {
    e.preventDefault();
    const v = $("#doneAtDate").value;
    if (!v || fromYMD(v) > today()) return fieldError($("#doneAtDate"), "Choisis une date passée ou aujourd'hui.");
    const d = fromYMD(v);
    const ts = toYMD(d) === toYMD(today()) ? Date.now() : new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
    closeSheet(dlgDoneAt);
    markDone(currentId, ts);
  });

  // ── Journal ─────────────────────────────────────────────────────
  const jf = { types: new Set(["done", "alert", "postpone"]), item: "", period: "all", from: "", to: "" };
  let jLimit = 150;
  function journalEvents() {
    const ev = [];
    for (const c of S.checks) ev.push({ kind: "done", id: c.id, itemId: c.itemId, ts: c.dateCheck, rec: c });
    for (const a of S.alerts) ev.push({ kind: "alert", id: a.id, itemId: a.itemId, ts: a.dateAlert, rec: a });
    for (const p of S.postpones) ev.push({ kind: "postpone", id: p.id, itemId: p.itemId, ts: p.datePostpone, rec: p });
    return ev.sort((a, b) => b.ts - a.ts);
  }
  function entryDetail(ev) {
    if (ev.kind === "done") return "Fait";
    if (ev.kind === "alert") return `Échéance atteinte, prévue le ${fmtShort(fromYMD(ev.rec.dueDateYMD))}`;
    const days = Number(ev.rec.days) || 0;
    return `Reporté de ${plural(days, "jour", "jours")}, au ${fmtShort(fromYMD(ev.rec.newDueDateYMD))}`;
  }
  function periodRange() {
    if (jf.period === "all") return null;
    if (jf.period === "custom") {
      return [jf.from ? fromYMD(jf.from).getTime() : -Infinity, jf.to ? addDays(fromYMD(jf.to), 1).getTime() - 1 : Infinity];
    }
    return [addDays(today(), -Number(jf.period)).getTime(), Infinity];
  }
  function renderJournal() {
    const sel = $("#jItem");
    const names = new Map(S.items.map(i => [String(i.id), i.description]));
    sel.innerHTML = `<option value="">Toutes les tâches</option>` +
      [...S.items].sort((a, b) => a.description.localeCompare(b.description, "fr"))
        .map(i => `<option value="${esc(i.id)}">${esc(i.description)}</option>`).join("");
    if (!names.has(jf.item)) jf.item = "";
    sel.value = jf.item;
    $("#jPeriod").value = jf.period;
    $("#jCustom").classList.toggle("hidden", jf.period !== "custom");
    $$(".filters .chip").forEach(c => c.setAttribute("aria-pressed", String(jf.types.has(c.dataset.type))));

    let ev = journalEvents().filter(e => jf.types.has(e.kind));
    if (jf.item) ev = ev.filter(e => String(e.itemId) === jf.item);
    const range = periodRange();
    if (range) ev = ev.filter(e => e.ts >= range[0] && e.ts <= range[1]);

    const total = S.checks.length + S.alerts.length + S.postpones.length;
    $("#journalCount").textContent = ev.length ? plural(ev.length, "entrée", "entrées") : "";
    const out = $("#journalList");
    if (!ev.length) {
      out.innerHTML = `<p class="empty">${total ? "Aucune entrée pour ces filtres." : "Le journal se remplit quand une tâche est faite, reportée ou arrive à échéance."}</p>`;
      return;
    }
    let html = "", month = "";
    for (const e of ev.slice(0, jLimit)) {
      const d = new Date(e.ts);
      const m = `${d.getFullYear()}-${d.getMonth()}`;
      if (m !== month) {
        if (month) html += "</ul>";
        month = m;
        html += `<h2 class="section-title"><span>${capital(fmt(d, { month: "long", year: "numeric" }))}</span></h2><ul class="list">`;
      }
      html += `<li><button type="button" class="entry" data-kind="${e.kind}" data-id="${esc(e.id)}">
        <span class="dot" aria-hidden="true"></span>
        <span class="entry-text"><span class="entry-title">${esc(names.get(String(e.itemId)) ?? "Tâche supprimée")}</span>
        <span class="entry-detail">${esc(entryDetail(e))}</span></span>
        <time datetime="${new Date(e.ts).toISOString()}"><b>${esc(fmt(e.ts, { day: "numeric", month: "short" }))}</b>${esc(new Date(e.ts).toLocaleTimeString("fr-CA", { hour: "2-digit", minute: "2-digit" }))}</time></button></li>`;
    }
    html += "</ul>";
    if (ev.length > jLimit) html += `<button type="button" class="btn more" id="jMore">Afficher plus (${ev.length - jLimit})</button>`;
    out.innerHTML = html;
  }
  $(".filters .chips").addEventListener("click", e => {
    const c = e.target.closest(".chip");
    if (!c) return;
    const t = c.dataset.type;
    if (jf.types.has(t) && jf.types.size > 1) jf.types.delete(t); else jf.types.add(t);
    renderJournal();
  });
  $("#jItem").addEventListener("change", e => { jf.item = e.target.value; renderJournal(); });
  $("#jPeriod").addEventListener("change", e => { jf.period = e.target.value; renderJournal(); });
  $("#jFrom").addEventListener("change", e => { jf.from = e.target.value; renderJournal(); });
  $("#jTo").addEventListener("change", e => { jf.to = e.target.value; renderJournal(); });
  $("#journalList").addEventListener("click", e => {
    if (e.target.id === "jMore") { jLimit += 300; return renderJournal(); }
    const b = e.target.closest(".entry");
    if (b) openEntry(b.dataset.kind, b.dataset.id);
  });

  const dlgEntry = $("#dlgEntry");
  let entryRef = null;
  const storeOf = kind => ({ done: "checks", alert: "alerts", postpone: "postpones" }[kind]);
  function openEntry(kind, id) {
    const arr = S[storeOf(kind)];
    const rec = arr.find(x => String(x.id) === String(id));
    if (!rec) return;
    entryRef = { kind, rec };
    const ts = rec.dateCheck ?? rec.dateAlert ?? rec.datePostpone;
    $("#entryTitle").textContent = getItem(rec.itemId)?.description ?? "Tâche supprimée";
    $("#entryDetail").textContent = `${entryDetail({ kind, rec })}. Noté le ${fmtDT(ts)}.`;
    const editable = kind === "done";
    $("#entryDateWrap").hidden = !editable;
    $("#entrySave").hidden = !editable;
    if (editable) {
      const d = new Date(ts), p = C.pad2;
      $("#entryDate").value = `${toYMD(d)}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    openSheet(dlgEntry);
  }
  $("#entryForm").addEventListener("submit", e => {
    e.preventDefault();
    if (!entryRef || entryRef.kind !== "done") return;
    const ts = new Date($("#entryDate").value).getTime();
    if (!Number.isFinite(ts)) return fieldError($("#entryDate"), "Date invalide.");
    if (ts > Date.now() + 60000) return fieldError($("#entryDate"), "La date ne peut pas être dans le futur.");
    entryRef.rec.dateCheck = ts;
    commit([{ store: "checks", value: entryRef.rec }]);
    closeSheet(dlgEntry);
    snack("Date modifiée.");
  });
  $("#entryDelete").addEventListener("click", async () => {
    if (!entryRef) return;
    const { kind, rec } = entryRef;
    const ok = await ask({
      title: "Supprimer cette entrée ?",
      text: kind === "done" ? "L'échéance de la tâche sera recalculée sans cet entretien."
        : kind === "postpone" ? "Le report reste appliqué à la tâche ; seule la ligne du journal disparaît." : "",
      ok: "Supprimer", danger: true,
    });
    if (!ok) return;
    const store = storeOf(kind);
    S[store] = S[store].filter(x => x !== rec);
    if (kind === "alert") {
      S.settings.alertIgnore = [...(S.settings.alertIgnore || []), rec.dueKey].slice(-300);
      saveSettings();
    }
    commit([{ store, del: rec.id }]);
    closeSheet(dlgEntry);
    snack("Entrée supprimée.");
  });

  $("#btnClearJournal").addEventListener("click", async () => {
    const n = S.checks.length + S.alerts.length + S.postpones.length;
    if (!n) return snack("Le journal est déjà vide.");
    const ok = await ask({ title: "Vider le journal ?", text: `${plural(n, "entrée sera supprimée", "entrées seront supprimées")}. Les tâches gardent leur prochaine échéance.`, ok: "Vider", danger: true });
    if (!ok) return;
    const ops = [{ store: "checks", clear: true }, { store: "alerts", clear: true }, { store: "postpones", clear: true }];
    for (const r of rows) {
      r.item.dateDebut = r.st.refYMD;              // garde la même base de calcul
      ops.push({ store: "items", value: r.item });
    }
    S.settings.alertIgnore = rows.filter(r => r.st.isDue).map(r => `${r.item.id}|${r.st.dueYMD}`);
    alertKeys = new Set(S.settings.alertIgnore);
    ops.push({ store: "meta", value: { key: "settings", value: S.settings } });
    S.checks = []; S.alerts = []; S.postpones = [];
    commit(ops);
    snack("Journal vidé.");
  });

  // ── Réglages ────────────────────────────────────────────────────
  function getReg() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    return Promise.race([navigator.serviceWorker.ready, sleep(4000).then(() => null)]);
  }
  function renderSettings() {
    const hour = $("#sHour");
    if (!hour.options.length) for (let h = 5; h <= 22; h++) hour.add(new Option(`${h} h`, String(h)));
    hour.value = String(S.settings.hour);
    const hour2 = $("#sHour2");
    if (!hour2.options.length) hour2.innerHTML = '<option value="-1">Aucun</option>' + hour.innerHTML;
    hour2.value = String(S.settings.hour2);

    // Notifications
    const st = $("#notifStatus"), bOn = $("#btnNotif"), bTest = $("#btnNotifTest");
    const perm = hasNotif ? Notification.permission : "unsupported";
    bOn.hidden = perm !== "default";
    bTest.hidden = perm !== "granted";
    st.textContent =
      perm === "granted" ? "Les notifications sont activées." :
      perm === "denied" ? "Les notifications sont bloquées pour Entretien. Réactive-les dans les réglages du téléphone ou du navigateur." :
      perm === "default" ? "Active les notifications pour être averti quand une tâche arrive à échéance." :
      isIOS && !isStandalone() ? "Sur iPhone, les notifications fonctionnent seulement dans l'app installée : dans Safari, touche Partager puis « Sur l'écran d'accueil », et ouvre Entretien depuis l'icône." :
      "Ce navigateur ne permet pas les notifications.";
    const granted = perm === "granted";
    const lines = [
      ["Pastille sur l'icône de l'app", !("setAppBadge" in navigator) ? ["Non offerte ici", "off"] : granted ? ["Active", "on"] : ["Après activation", "off"]],
      ["Rappel sans serveur (Android)",
        periodicState === "active" ? ["Actif", "on"] :
        periodicState === "not-installed" ? ["Installe l'app d'abord", "off"] :
        periodicState === "unsupported" ? ["Non offert ici", "off"] : [granted ? "Vérification…" : "Après activation", "off"]],
      ["Rappel par serveur", S.settings.pushUrl ? ["Connecté", "on"] : ["Non configuré", "off"]],
    ];
    $("#notifChecklist").innerHTML = lines.map(([k, [v, c]]) => `<li><span>${k}</span><b class="${c}">${v}</b></li>`).join("");

    // Serveur
    const url = $("#sPushUrl");
    if (document.activeElement !== url && !url.value) url.value = S.settings.pushUrl || "";
    const connected = !!S.settings.pushUrl;
    $("#btnPushConnect").textContent = connected ? "Reconnecter" : "Connecter";
    $("#btnPushTest").hidden = !connected;
    $("#btnPushOff").hidden = !connected;
    if (!$("#pushStatus").dataset.msg) {
      $("#pushStatus").textContent = connected
        ? `Connecté${S.settings.pushSyncedAt ? `, mis à jour ${ago(S.settings.pushSyncedAt)}` : ""}. Un rappel arrive aux heures choisies tant qu'une tâche est à faire.`
        : "";
    }

    // Sauvegarde
    const le = S.settings.lastExport;
    $("#backupStatus").textContent = le
      ? `Dernière sauvegarde : ${ago(le)}.${daysBetween(dayStart(le), today()) > 60 ? " Pense à en refaire une." : ""}`
      : "Aucune sauvegarde pour l'instant. Exporte un fichier de temps en temps : c'est ta copie si le téléphone est changé ou réinitialisé.";

    // Application
    $("#btnInstall").hidden = !deferredPrompt || isStandalone();
    $("#installStatus").textContent =
      isStandalone() ? "L'app est installée sur cet appareil." :
      isIOS ? "Pour l'installer sur iPhone : dans Safari, touche Partager puis « Sur l'écran d'accueil »." :
      deferredPrompt ? "Installe l'app pour l'ouvrir en plein écran et recevoir les rappels." :
      "Pour l'installer, ouvre le menu du navigateur et choisis « Installer l'application » ou « Ajouter à l'écran d'accueil ».";
    $("#appInfo").textContent = `Version ${APP_VERSION}.` + (persisted ? " Les données sont protégées contre l'effacement automatique du navigateur." : "");
  }
  function setPushStatus(msg, sticky = true) {
    const el = $("#pushStatus");
    el.textContent = msg;
    if (sticky) el.dataset.msg = "1"; else delete el.dataset.msg;
  }

  for (const [id, key] of [["#sHour", "hour"], ["#sHour2", "hour2"]]) $(id).addEventListener("change", e => {
    S.settings[key] = Number(e.target.value);
    saveSettings();
    if (S.settings.pushUrl) syncPush(true).catch(err => setPushStatus("Mise à jour du serveur impossible : " + err.message));
  });

  $("#btnNotif").addEventListener("click", async () => {
    const p = await Notification.requestPermission();
    if (p === "granted") { await setupPeriodic(); updateBadge(); snack("Notifications activées."); }
    renderSettings();
  });
  $("#btnNotifTest").addEventListener("click", async () => {
    const opts = { body: "Les notifications fonctionnent.", icon: "icons/icon-192.png", badge: "icons/badge-96.png", tag: "entretien-test" };
    try {
      const reg = await getReg();
      if (reg) await reg.showNotification("Entretien", opts);
      else new Notification("Entretien", opts);
    } catch (e) { snack("Notification impossible : " + e.message); }
  });

  async function setupPeriodic() {
    if (!hasNotif || Notification.permission !== "granted") return;
    const reg = await getReg();
    if (!reg || !("periodicSync" in reg)) { periodicState = "unsupported"; return; }
    try {
      const p = await navigator.permissions.query({ name: "periodic-background-sync" });
      if (p.state !== "granted") { periodicState = isStandalone() ? "unsupported" : "not-installed"; return; }
      await reg.periodicSync.register("entretien-rappel", { minInterval: 4 * 3600 * 1000 });
      periodicState = "active";
    } catch { periodicState = "unsupported"; }
  }

  function updateBadge() {
    const n = rows.filter(r => r.st.isDue).length;
    const tb = $("#tabBadge");
    tb.hidden = !n;
    tb.textContent = n;
    if ("setAppBadge" in navigator) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  }

  // Serveur de rappels (Web Push)
  const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
  function normUrl(v) {
    v = v.trim().replace(/\/+$/, "");
    if (!v) return "";
    if (!/^https?:\/\//i.test(v)) v = "https://" + v;
    try { return new URL(v).href.replace(/\/+$/, ""); } catch { return null; }
  }
  async function serverPost(path, data) {
    const r = await fetch(S.settings.pushUrl + path, { method: "POST", headers: { "content-type": "text/plain;charset=UTF-8" }, body: JSON.stringify(data) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `le serveur répond ${r.status}`);
    return out;
  }
  $("#btnPushConnect").addEventListener("click", async () => {
    const url = normUrl($("#sPushUrl").value);
    if (!url) return setPushStatus(url === null ? "Cette adresse n'est pas valide." : "Entre l'adresse de ton serveur (elle se termine souvent par workers.dev).");
    if (!pushSupported()) return setPushStatus(isIOS && !isStandalone() ? "Installe d'abord l'app sur l'écran d'accueil, puis ouvre-la depuis l'icône." : "Ce navigateur ne gère pas les notifications push.");
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm !== "granted") return setPushStatus("Il faut autoriser les notifications pour utiliser le serveur.");
    setPushStatus("Connexion…");
    try {
      const reg = await getReg();
      if (!reg) throw new Error("le service worker n'est pas actif (recharge la page)");
      const res = await fetch(url + "/cle");
      if (!res.ok) throw new Error(`le serveur répond ${res.status}`);
      const { publicKey } = await res.json();
      let sub = await reg.pushManager.getSubscription();
      if (sub) { await sub.unsubscribe(); sub = null; }   // toujours repartir d'un abonnement neuf
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(publicKey) });
      S.settings.pushUrl = url;
      S.settings.pushSig = "";
      await syncPush(true);
      setPushStatus("", false);
      await setupPeriodic();
      renderSettings();
      loadPushEtat().catch(() => {});
      snack("Serveur de rappels connecté.");
    } catch (e) {
      setPushStatus("Connexion impossible : " + e.message);
    }
  });
  $("#btnPushTest").addEventListener("click", async () => {
    try {
      const reg = await getReg();
      const sub = await reg?.pushManager.getSubscription();
      if (!sub) throw new Error("abonnement absent, touche Reconnecter");
      await serverPost("/test", { endpoint: sub.endpoint });
      snack("Demande envoyée : la notification devrait arriver dans quelques secondes.");
    } catch (e) { setPushStatus("Test impossible : " + e.message); }
  });
  $("#btnPushOff").addEventListener("click", async () => {
    try {
      const reg = await getReg();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await serverPost("/desabonnement", { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
    } catch (e) { console.warn(e); }
    S.settings.pushUrl = ""; S.settings.pushSig = ""; S.settings.pushSyncedAt = 0;
    pushEtat = null; showPushEtat();
    saveSettings();
    $("#sPushUrl").value = "";
    setPushStatus("", false);
    renderSettings();
    snack("Serveur déconnecté.");
  });

  // Ce que le serveur sait de ce téléphone (affiché dans Réglages).
  let pushEtat = null;
  async function loadPushEtat() {
    if (!S.settings.pushUrl || !pushSupported()) return;
    const sub = await (await getReg())?.pushManager.getSubscription();
    if (!sub) return;
    const lire = () => serverPost("/etat", { endpoint: sub.endpoint }).catch(() => null);
    pushEtat = await lire();
    // Le serveur vient d'être mis à jour et n'a pas encore les bonnes heures.
    if (pushEtat?.connu && String(pushEtat.hours) !== String(C.reminderHours(S.settings))) { await syncPush(true); pushEtat = await lire(); }
    showPushEtat();
  }
  function showPushEtat() {
    const e = pushEtat, el = $("#pushEtat");
    el.textContent = !S.settings.pushUrl || !e ? "" : e.connu === false ? "Le serveur ne connaît plus ce téléphone : touche Reconnecter." :
      [`Prochaine échéance : ${e.next || "aucune"}`, `${e.hours?.length > 1 ? "heures" : "heure"} : ${(e.hours || [e.hour]).map(h => h + " h").join(" et ")}`, `dernier rappel envoyé : ${e.lastSent || "aucun"}`,
       `dernière vérification du serveur : ${e.cron ? new Date(e.cron).toLocaleString("fr-CA") : "jamais (déclencheur Cron à vérifier)"}`,
       ...(e.err ? [`dernier envoi refusé (erreur ${e.err})`] : [])].join(" · ");
  }

  let pushTimer;
  function schedulePushSync() {
    if (!S.settings.pushUrl) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => syncPush().catch(e => console.warn("Synchro serveur :", e)), 1500);
  }
  // Le serveur ne reçoit que la prochaine date d'échéance (aucun nom de tâche).
  async function syncPush(force = false) {
    if (!S.settings.pushUrl || !pushSupported()) return;
    const reg = await getReg();
    if (!reg) return;
    let sub = await reg.pushManager.getSubscription();
    // Revérifie l'inscription au moins toutes les 12 h : le serveur ou le téléphone
    // peut l'avoir perdue sans prévenir.
    const stale = Date.now() - (S.settings.pushSyncedAt || 0) > 12 * 3600 * 1000;
    if (sub && S.settings.pushSig && (stale || force)) {
      const etat = await serverPost("/etat", { endpoint: sub.endpoint }).catch(() => null);
      if (etat) pushEtat = etat;
      if (etat?.connu === false) { await sub.unsubscribe(); sub = null; }   // abonnement expiré : on en crée un neuf
    }
    if (!sub) {
      if (Notification.permission !== "granted") return;
      const { publicKey } = await (await fetch(S.settings.pushUrl + "/cle")).json();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(publicKey) });
    }
    const body = {
      subscription: sub.toJSON(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hour: Number(S.settings.hour),
      hours: C.reminderHours(S.settings),
      next: rows.length ? rows[0].st.dueYMD : null,
    };
    const sig = JSON.stringify([sub.endpoint, body.tz, body.hours, body.next]);
    if (!force && !stale && sig === S.settings.pushSig) return;
    await serverPost("/abonnement", body);
    S.settings.pushSig = sig;
    S.settings.pushSyncedAt = Date.now();
    saveSettings();
  }

  // Sauvegarde
  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  $("#btnExport").addEventListener("click", async () => {
    const payload = {
      app: "Entretien", schemaVersion: 3, exportedAt: new Date().toISOString(),
      data: { items: S.items, checks: S.checks, alerts: S.alerts, postpones: S.postpones },
    };
    const name = `entretien-sauvegarde-${toYMD(today())}.json`;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const file = new File([blob], name, { type: "application/json" });
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: "Sauvegarde Entretien" }); }
      catch (e) { if (e.name === "AbortError") return; download(blob, name); }
    } else {
      download(blob, name);
    }
    S.settings.lastExport = Date.now();
    saveSettings();
    renderSettings();
    snack("Sauvegarde exportée.");
  });
  $("#btnImport").addEventListener("click", () => $("#fileInput").click());
  $("#fileInput").addEventListener("change", async e => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    let json;
    try { json = JSON.parse(await file.text()); } catch { return snack("Ce fichier n'est pas un JSON valide."); }
    if (!json || json.app !== "Entretien" || !json.data) return snack("Ce fichier n'est pas une sauvegarde Entretien.");
    const arr = v => Array.isArray(v) ? v.filter(x => x && x.id != null) : [];
    const d = json.data;
    const items = arr(d.items).filter(i => i.description && i.dateDebut && Number(i.intervalJours) >= 1);
    const checks = arr(d.checks), alerts = arr(d.alerts), postpones = arr(d.postpones);
    const nLog = checks.length + alerts.length + postpones.length;
    const ok = await ask({
      title: "Remplacer les données ?",
      text: `La sauvegarde contient ${plural(items.length, "tâche", "tâches")} et ${plural(nLog, "entrée", "entrées")} de journal. Les données actuelles seront remplacées.`,
      ok: "Remplacer", danger: true,
    });
    if (!ok) return;
    Object.assign(S, { items, checks, alerts, postpones });
    S.seed = maxId() + 1;
    S.settings.alertIgnore = [];
    alertKeys = new Set(alerts.map(a => a.dueKey));
    const ops = ["items", "checks", "alerts", "postpones"].map(store => ({ store, clear: true }));
    for (const store of ["items", "checks", "alerts", "postpones"]) S[store].forEach(value => ops.push({ store, value }));
    ops.push({ store: "meta", value: { key: "settings", value: S.settings } });
    await commit(ops);
    snack("Import terminé.");
  });

  // Installation
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault();
    deferredPrompt = e;
    if (view === "reglages") renderSettings();
  });
  window.addEventListener("appinstalled", () => { deferredPrompt = null; renderSettings(); });
  $("#btnInstall").addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice.catch(() => {});
    deferredPrompt = null;
    renderSettings();
  });

  // ── Message éphémère ────────────────────────────────────────────
  let snackTimer;
  function snack(text, label, action) {
    $("#snackText").textContent = text;
    const b = $("#snackAction");
    b.hidden = !label;
    b.textContent = label || "";
    b.onclick = label ? () => { hideSnack(); action(); } : null;
    $("#snackbar").classList.add("show");
    document.body.classList.add("snack-on");
    clearTimeout(snackTimer);
    snackTimer = setTimeout(hideSnack, label ? 6000 : 3200);
  }
  function hideSnack() {
    $("#snackbar").classList.remove("show");
    document.body.classList.remove("snack-on");
  }

  // ── Navigation entre onglets ────────────────────────────────────
  const VIEWS = ["taches", "journal", "reglages"];
  function route() {
    const v = location.hash.slice(1);
    view = VIEWS.includes(v) ? v : "taches";
    VIEWS.forEach(n => { $(`#view-${n}`).hidden = n !== view; });
    $$(".tabbar a").forEach(a => a.dataset.view === view ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
    if (view === "journal") { jLimit = 150; renderJournal(); }
    if (view === "reglages") { renderSettings(); loadPushEtat().catch(() => {}); }
    window.scrollTo(0, 0);
  }
  let pushedFromTasks = false;
  function goTo(v) {
    if (v === view) return window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
    if (view === "taches" && v !== "taches") { pushedFromTasks = true; location.hash = v; }
    else if (v === "taches" && pushedFromTasks) { pushedFromTasks = false; history.back(); }
    else location.replace("#" + v);
  }
  $$(".tabbar a").forEach(a => a.addEventListener("click", e => { e.preventDefault(); goTo(a.dataset.view); }));
  window.addEventListener("hashchange", () => { if (location.hash.slice(1) === "taches" || !location.hash) pushedFromTasks = false; route(); });

  document.addEventListener("keydown", e => {
    if (stack.length || e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select")) return;
    if (e.key === "n") { e.preventDefault(); openEdit(null); }
    else if (e.key === "/" && view === "taches") { e.preventDefault(); $("#searchWrap").classList.remove("hidden"); $("#search").focus(); }
  });

  // ── Démarrage ───────────────────────────────────────────────────
  async function init() {
    if (history.state?.sheet) history.replaceState(null, "");
    await load();
    route();
    refresh();

    if (navigator.storage?.persisted) {
      persisted = await navigator.storage.persisted().catch(() => false);
      if (!persisted && isStandalone() && S.items.length) persisted = await navigator.storage.persist().catch(() => false);
    }

    const params = new URLSearchParams(location.search);
    if (params.has("ajouter")) {
      history.replaceState(null, "", location.pathname + location.hash);
      openEdit(null);
    }

    if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register("./sw.js").catch(e => console.warn("Service worker :", e));
      let reloading = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || reloading || stack.length) return;   // nouvelle version : on recharge
        reloading = true;
        location.reload();
      });
      setupPeriodic().then(() => { if (view === "reglages") renderSettings(); });
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {});
    });
    setInterval(() => { if (toYMD(today()) !== renderedDay) refresh(); }, 60 * 1000);
  }
  init();
})();

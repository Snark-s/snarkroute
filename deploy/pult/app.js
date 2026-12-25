"use strict";
/* Пульт владельца. Ключ приходит один раз во фрагменте ссылки (#k=…), фрагмент браузер на сервер не передаёт.
   Дальше он лежит в IndexedDB как неизвлекаемый CryptoKey. Всё, что пришло из Мастерской, выводится только текстом. */
(() => {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const $ = id => document.getElementById(id);
  const main = $("main"), tabs = $("tabs"), toast = $("toast"), link = $("link");
  const TABS = [["now", "Сейчас"], ["new", "Поручить"], ["limits", "Лимиты"], ["secretary", "Секретарь"]];
  const LIFE = { restart: 10 * 60, limits: 60 * 60, other: 24 * 3600 };
  let keys, snap, tag = "", agentAt = 0, skew = 0, offline = "", tab = "now", timer, dirty = false, busyRead = false, notice = "";
  const pending = new Map();   // id -> {label, at}
  const log = [];              // последние ответы: {label, ok, text, at}
  const draft = { text: "", kind: "analysis", when: "", via: "send", msg: "", answers: {} };

  const b64 = bytes => { let s = ""; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64 = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");

  function el(name, props, ...children) {
    const node = document.createElement(name);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === false) continue;
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key in node && key !== "list") node[key] = value; else node.setAttribute(key, value);
    }
    for (const child of children.flat()) if (child !== undefined && child !== null && child !== false) node.append(child);
    return node;
  }

  /* ---------- ключ ---------- */
  function db(mode, run) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open("pult", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("keys");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction("keys", mode), request = run(tx.objectStore("keys"));
        tx.oncomplete = () => { open.result.close(); resolve(request.result); };
        tx.onerror = () => reject(tx.error);
      };
    });
  }
  async function derive(secret) {
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits", "deriveKey"]);
    const params = info => ({ name: "HKDF", hash: "SHA-256", salt: enc.encode("snark-pult-v1"), info: enc.encode(info) });
    return { aes: await crypto.subtle.deriveKey(params("enc"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      token: hex(await crypto.subtle.deriveBits(params("client"), base, 256)) };
  }
  async function loadKeys() {
    const match = /(?:^#|&)k=([A-Za-z0-9_-]{43})/.exec(location.hash);
    if (location.hash) history.replaceState(null, "", location.pathname);
    if (match) { const fresh = await derive(unb64(match[1])); try { await db("readwrite", s => s.put(fresh, "main")); } catch { say("Браузер не сохранил ключ: после закрытия вкладки понадобится ссылка заново."); } return fresh; }
    return db("readonly", s => s.get("main")).catch(() => undefined);
  }
  async function seal(value, aad) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, keys.aes, enc.encode(JSON.stringify(value))));
    const all = new Uint8Array(12 + data.length); all.set(iv); all.set(data, 12); return b64(all);
  }
  async function open(blob, aad) {
    const all = unb64(blob);
    return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12), additionalData: enc.encode(aad) }, keys.aes, all.slice(12))));
  }

  /* ---------- связь ---------- */
  async function call(body) {
    const response = await fetch("api.php", { method: "POST", headers: { "Content-Type": "application/json", "X-Pult-Token": keys.token }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    if (response.status === 401) { const error = new Error("Ссылка больше не действует. Открой новую из Мастерской."); error.gone = true; throw error; }
    if (!response.ok) throw new Error(response.status === 429 ? "Очередь команд полна: дождись ответа дома." : "Хостинг ответил ошибкой " + response.status + ".");
    return response.json();
  }
  const say = text => { toast.textContent = text; toast.hidden = false; clearTimeout(say.t); say.t = setTimeout(() => { toast.hidden = true; }, 6000); };

  async function send(cmd, args, label) {
    const id = hex(crypto.getRandomValues(new Uint8Array(16)));
    const now = Math.floor(Date.now() / 1000 + skew), life = cmd === "restart" ? LIFE.restart : cmd.startsWith("limits") ? LIFE.limits : LIFE.other;
    try {
      await call({ action: "send", id, blob: await seal({ v: 1, id, cmd, args, at: now, exp: now + life }, "cmd:" + id) });
      pending.set(id, { label, at: Date.now() });
      say(home() ? label + ": отправлено" : label + ": отправлено. Мастерская не на связи, выполнит, когда появится" + (life < LIFE.other ? ", если успеет за " + Math.round(life / 60) + " мин" : ""));
      render(); schedule(1200); return true;
    } catch (error) { say(error.message || "Не отправлено"); return false; }
  }
  const home = () => agentAt && Date.now() / 1000 + skew - agentAt < 75;

  async function read() {
    if (busyRead || !keys) return;
    busyRead = true;
    try {
      const reply = await call({ action: "read", have: tag, ids: [...pending.keys()] });
      skew = reply.now - Date.now() / 1000; agentAt = reply.agentAt; offline = "";
      let changed = false;
      if (reply.snapshot) {
        const next = await open(reply.snapshot.blob, "snap"); tag = reply.snapshot.tag;
        if (!snap || next.at >= snap.at) { snap = next; changed = true; }
      }
      for (const [id, blob] of Object.entries(reply.results)) {
        const item = pending.get(id); if (!item) continue;
        const result = await open(blob, "res:" + id); pending.delete(id);
        log.unshift({ label: item.label, ok: result.ok, text: result.text, at: Date.now() }); log.length = Math.min(log.length, 8);
        say(item.label + ": " + result.text); changed = true;
      }
      for (const [id, item] of pending) if (!reply.waiting.includes(id) && !reply.results[id] && Date.now() - item.at > 60000) { pending.delete(id); changed = true; }
      status(); if (changed) render();
    } catch (error) {
      if (error.gone) { keys = undefined; await db("readwrite", s => s.delete("main")).catch(() => {}); welcome(error.message); return; }
      offline = error.name === "OperationError" ? "Ответ не расшифровался: открой новую ссылку из Мастерской" : navigator.onLine === false ? "Нет интернета" : error.message || "Нет связи с хостингом";
      status();
    } finally { busyRead = false; }
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (document.hidden || !keys) return;
    timer = setTimeout(async () => { await read(); schedule(pending.size ? 2000 : 5000); }, delay);
  }

  /* ---------- вид ---------- */
  const time = value => value ? new Date(value).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  const ago = seconds => seconds < 90 ? "только что" : seconds < 5400 ? Math.round(seconds / 60) + " мин назад" : seconds < 172800 ? Math.round(seconds / 3600) + " ч назад" : Math.round(seconds / 86400) + " дн назад";
  const money = n => Number(n || 0).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  const badge = (tone, text) => el("span", { className: "badge " + tone }, text);
  const problem = (name, what) => snap.errors && snap.errors[name] ? el("p", { className: "dim" }, what + " сейчас не прочитать: " + snap.errors[name]) : null;

  function status() {
    if (!keys) { link.textContent = "Нужна ссылка из Мастерской"; link.className = ""; return; }
    const live = home(), age = agentAt ? Date.now() / 1000 + skew - agentAt : 0;
    link.className = offline || !live ? "bad" : snap && snap.server.up ? "ok" : "bad";
    link.textContent = offline ? offline : !agentAt ? "Мастерская ещё ни разу не выходила на связь"
      : !live ? "Нет связи с домом, последний раз " + ago(age) : snap && !snap.server.up ? "Компьютер на связи, SnarkRoute не отвечает" : "На связи";
  }
  function typing() { const a = document.activeElement; return dirty || Boolean(a && main.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); }
  function render(force) {
    if (!keys) return;
    status();
    tabs.hidden = false;
    const questions = snap ? snap.questions.length : 0;
    tabs.replaceChildren(...TABS.map(([id, title]) => el("button", { type: "button", "aria-current": id === tab ? "page" : undefined, onclick: () => { tab = id; dirty = false; render(true); scrollTo(0, 0); } }, title, id === "secretary" && questions ? el("b", {}, " " + questions) : null)));
    if (!force && typing()) return;
    if (!snap) { main.replaceChildren(el("p", { className: "dim" }, "Жду первую сводку из Мастерской.")); return; }
    main.replaceChildren(...VIEWS[tab]().flat(9).filter(Boolean));
  }
  function journal() {
    if (!pending.size && !log.length) return null;
    return [el("h2", {}, "Команды"), el("div", { className: "card" },
      [...pending.values()].map(item => el("p", {}, item.label, " ", badge("decision", "ждёт ответа"))),
      log.map(item => el("p", {}, item.label, " ", badge(item.ok ? "ok" : "bad", item.ok ? "готово" : "не вышло"), el("br"), el("span", { className: "dim" }, item.text))))];
  }
  function taskCard(task) {
    const act = (cmd, label, extra) => el("button", { type: "button", ...extra, onclick: event => { event.target.disabled = true; void send(cmd, { taskId: task.id }, label); } }, label);
    return el("div", { className: "card" }, el("h3", {}, task.title), badge(task.status, task.label), task.executor ? el("span", { className: "dim" }, " · " + task.executor) : null,
      task.reason ? el("p", { className: "dim" }, task.reason) : null, task.next ? el("p", { className: "dim" }, task.next) : null,
      task.can.length ? el("div", { className: "row" }, task.can.includes("send") ? act("task.send", "Отправить исполнителю", { className: "primary" }) : null,
        task.can.includes("pause") ? act("task.pause", "Пауза") : null, task.can.includes("resume") ? act("task.resume", "Продолжить") : null) : null);
  }
  function confirmRestart(service, title) {
    return el("button", { type: "button", className: "danger", onclick: () => { if (confirm("Перезапустить " + title + "? Пока он поднимается, связь пропадёт примерно на минуту.")) void send("restart", { service }, "Перезапуск " + title); } }, "Перезапустить " + title);
  }

  const VIEWS = {
    now() {
      const server = snap.server, live = snap.tasks.filter(t => !t.ended), ended = snap.tasks.filter(t => t.ended);
      return [
        el("h2", {}, "Состояние"),
        el("div", { className: "card" },
          el("p", {}, "SnarkRoute ", badge(server.up ? "ok" : "bad", server.up ? "работает" : "не отвечает"), server.operation ? el("span", { className: "dim" }, " · " + server.operation) : null),
          el("p", {}, "SnarkBridge ", badge(server.bridge ? "ok" : "bad", server.bridge ? "работает" : "не отвечает")),
          snap.mode ? el("p", { className: "dim" }, "Режим компьютера: " + snap.mode) : null,
          el("p", { className: "dim" }, "Сводка от " + time(snap.at)),
          el("div", { className: "row" }, confirmRestart("snarkroute", "SnarkRoute"), confirmRestart("snarkbridge", "SnarkBridge"))),
        journal(), problem("status", "Задачи"),
        el("h2", {}, "Задачи"), live.length ? live.map(taskCard) : el("p", { className: "dim" }, "Незавершённых задач нет."),
        ended.length ? el("details", {}, el("summary", {}, "Последние завершённые (" + ended.length + ")"), ended.map(taskCard)) : null
      ];
    },
    new() {
      const text = el("textarea", { id: "text", value: draft.text, maxLength: 20000, placeholder: "Что сделать и какой результат нужен", oninput: e => { draft.text = e.target.value; } });
      const choose = (id, name, options) => [el("label", { htmlFor: id }, name), el("select", { id, onchange: e => { draft[id] = e.target.value; if (id === "via") render(true); } }, options.map(([value, title]) => el("option", { value, selected: draft[id] === value }, title)))];
      const secretary = draft.via === "secretary";
      return [el("h2", {}, "Новое поручение"), el("div", { className: "card" },
        el("label", { htmlFor: "text" }, "Поручение"), text,
        choose("via", "Куда", [["send", "Сразу исполнителю, которого советует Мастерская"], ["prepare", "Только подготовить, отправлю сам"], ["secretary", "Секретарю: пусть разложит на этапы"]]),
        secretary ? null : choose("kind", "Вид работы", [["analysis", "Разбор, исследование"], ["text", "Текст"], ["code_edit", "Код"], ["code_review", "Проверка кода"]]),
        secretary ? null : choose("when", "Когда", [["", "Как освободится исполнитель"], ["computer_free", "Когда компьютер свободен (ночь)"]]),
        el("div", { className: "row" }, el("button", { type: "button", className: "primary", onclick: async e => {
          const value = draft.text.trim(); if (!value) { say("Напиши, что сделать"); return; }
          e.target.disabled = true;
          const sent = secretary ? await send("secretary.message", { text: value }, "Цель Секретарю") : await send("task.create", { text: value, kind: draft.kind, when: draft.when, send: draft.via === "send" }, "Поручение");
          if (sent) draft.text = ""; render(true);
        } }, secretary ? "Отдать Секретарю" : draft.via === "send" ? "Поручить" : "Подготовить"))), journal()];
    },
    limits() {
      const parts = [];
      const save = (title, action) => el("div", { className: "row" }, el("button", { type: "button", className: "primary", onclick: async e => { e.target.disabled = true; dirty = false; if (!await action()) e.target.disabled = false; } }, title));
      const touch = () => { dirty = true; };
      const m = snap.money;
      parts.push(el("h2", {}, "Деньги агентов"), problem("money", "Лимит"));
      if (m) {
        const amount = el("input", { id: "amount", type: "number", min: 0, step: "any", inputMode: "decimal", value: m.amount ?? "", oninput: touch });
        const days = el("select", { id: "days", onchange: touch }, [["1", "в день"], ["2", "на 2 дня"], ["3", "на 3 дня"], ["7", "в неделю"], ["30", "в месяц"]].map(([v, t]) => el("option", { value: v, selected: String(m.days) === v }, t)));
        if (m.days && ![1, 2, 3, 7, 30].includes(m.days)) days.prepend(el("option", { value: String(m.days), selected: true }, "на " + m.days + " дн."));
        parts.push(el("div", { className: "card" }, el("p", {}, "Осталось " + money(m.remaining) + " ₽ из " + money(m.limit) + " ₽"), el("p", { className: "dim" }, "Общий лимит на период, агенты делят его сами." + (m.closed ? " " + m.note : "")),
          el("div", { className: "pair" }, el("div", {}, el("label", { htmlFor: "amount" }, "Сумма, ₽"), amount), el("div", {}, el("label", { htmlFor: "days" }, "Период"), days)),
          save("Сохранить лимит", async () => { const value = Number(amount.value); if (amount.value === "" || !(value >= 0)) { say("Укажи сумму"); return false; } return send("limits.money", { amount: value, days: Number(days.value), was: m.raw }, "Лимит " + money(value) + " ₽"); })));
      }
      parts.push(el("h2", {}, "Подписки"), problem("policy", "Лимиты подписок"));
      if (snap.policy) for (const [id, title] of [["codex", "Codex (ChatGPT)"], ["claude", "Claude"]]) {
        const p = snap.policy[id];
        const on = el("input", { type: "checkbox", checked: p.enabled, onchange: touch });
        const slider = (name, value, used, resets) => { const out = el("output", {}, value + "%"); const input = el("input", { type: "range", min: 0, max: 100, step: 5, value, "aria-label": title + ", " + name, oninput: e => { touch(); out.textContent = e.target.value + "%"; } });
          return { input, node: [el("label", {}, name + ": до ", out, used === null ? "" : " · потрачено " + Math.round(used) + "%" + (resets ? ", сброс " + time(resets) : "")), input] }; };
        const five = slider("За 5 часов", p.five, p.fiveUsed, p.fiveReset), week = slider("За неделю", p.week, p.weekUsed, p.weekReset);
        parts.push(el("div", { className: "card" }, el("h3", {}, title), el("label", { className: "check" }, on, "Агенты могут тратить сами"), five.node, week.node,
          save("Сохранить", () => send("limits.policy", { subscription: id, enabled: on.checked, five: Number(five.input.value), week: Number(week.input.value) }, "Лимиты " + title))));
      }
      parts.push(el("h2", {}, "Платные API, в неделю"), problem("providers", "Деньги провайдеров"));
      for (const p of snap.providers || []) {
        const input = el("input", { type: "number", min: 0, step: "any", inputMode: "decimal", value: p.amount ?? "", "aria-label": "Недельный лимит " + p.label, oninput: touch });
        const currency = el("select", { "aria-label": "Валюта " + p.label, onchange: touch }, ["USD", "RUB"].map(c => el("option", { value: c, selected: p.currency === c }, c === "USD" ? "$" : "₽")));
        parts.push(el("details", { className: "card" }, el("summary", {}, p.label + " · " + (p.amount === null ? "лимита нет" : "потрачено " + money(p.spentUsd) + " $ из " + money(p.limitUsd) + " $")),
          el("div", { className: "pair" }, input, currency), save("Сохранить", async () => { if (input.value === "" || !(Number(input.value) >= 0)) { say("Укажи сумму"); return false; } return send("limits.provider", { provider: p.id, amount: Number(input.value), currency: currency.value }, "Лимит " + p.label); })));
      }
      parts.push(journal());
      return parts;
    },
    secretary() {
      const message = el("textarea", { id: "msg", value: draft.msg, maxLength: 20000, placeholder: "Цель или поручение своими словами", oninput: e => { draft.msg = e.target.value; } });
      const question = q => {
        const field = el("textarea", { value: draft.answers[q.key] || "", maxLength: 4000, "aria-label": "Ответ на вопрос", placeholder: "Твой ответ", oninput: e => { draft.answers[q.key] = e.target.value; } });
        const go = (action, label, need, extra) => el("button", { type: "button", ...extra, onclick: async e => {
          const answer = (draft.answers[q.key] || "").trim(); if (need && !answer) { say("Напиши ответ"); return; }
          if (action === "stop" && !confirm("Остановить эту задачу?")) return;
          e.target.disabled = true; if (await send("secretary.answer", { key: q.key, taskId: q.taskId, digest: q.digest, action, answer }, label)) { delete draft.answers[q.key]; document.activeElement.blur(); render(true); }
        } }, label);
        return el("div", { className: "card" }, el("p", { className: "dim" }, [q.from, q.at && time(q.at)].filter(Boolean).join(" · ")), el("p", { className: "pre" }, q.text), q.hint ? el("p", { className: "dim pre" }, q.hint) : null, field,
          el("div", { className: "row" }, go("answer", "Ответить", true, { className: "primary" }), q.budget ? go("extend", "Продлить") : null, q.taskId ? go("stop", "Остановить задачу", false, { className: "danger" }) : null));
      };
      return [el("h2", {}, "Вопросы к тебе"), problem("questions", "Часть вопросов"), snap.questions.length ? snap.questions.map(question) : el("p", { className: "dim" }, "Сейчас вопросов нет."),
        snap.grants ? el("p", { className: "dim" }, "Ждут разрешения: " + snap.grants + ". Доверенности подтверждаются только в Telegram Секретаря или в Мастерской.") : null,
        el("h2", {}, "Написать Секретарю"), el("div", { className: "card" }, message, el("div", { className: "row" }, el("button", { type: "button", className: "primary", onclick: async e => {
          const text = draft.msg.trim(); if (!text) { say("Напиши сообщение"); return; } e.target.disabled = true; if (await send("secretary.message", { text }, "Сообщение Секретарю")) draft.msg = ""; render(true); } }, "Отправить"))),
        journal(), el("h2", {}, "Что сообщала"), problem("secretary", "Отчёты"), (snap.reports || []).length ? snap.reports.map(r => el("div", { className: "card" }, el("p", { className: "dim" }, time(r.at)), el("p", { className: "pre" }, r.text))) : el("p", { className: "dim" }, "Отчётов пока нет.")];
    }
  };

  function welcome(text) {
    status(); tabs.hidden = true;
    main.replaceChildren(el("div", { className: "card" }, el("h2", {}, "Подключи этот телефон"), text ? el("p", {}, text) : null,
      el("p", {}, "Дома открой Мастерскую, раздел «Система», плитка «Пульт через интернет», и наведи камеру на код.")));
  }

  document.addEventListener("visibilitychange", () => schedule(0));
  addEventListener("online", () => schedule(0));
  addEventListener("hashchange", () => location.reload());
  (async () => {
    if (!window.isSecureContext || !crypto.subtle) { main.textContent = "Пульт работает только по https."; return; }
    try { keys = await loadKeys(); } catch { keys = undefined; }
    if (!keys) { welcome(notice); return; }
    render(true); schedule(0);
  })();
})();

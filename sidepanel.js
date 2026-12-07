// Side panel: walks the participant through the study and stores results in chrome.storage.local.

const CHATGPT = "https://chatgpt.com/";
const SETTINGS_URL = CHATGPT + "settings/personalization";
const BILLING_URL = CHATGPT + "settings/billing";
const TEMP_URL = CHATGPT + "?temporary-chat=true";
const DWELL_MS = 40000; // minimum time on a pick-one question before it can be answered
const POLL_MS = 1500;

// Things the extension cannot observe reliably; exported so analysts know they rest on the participant.
const UNVERIFIED = [
  "Whether web search was actually used for a response (only links in the response are counted)",
  "Chat mode (not Work), and Instant thinking + GPT-6 (Plus/Pro/Team/Other) or Think off (Free/Go): confirmed by the participant per prompt, not observed",
  "Settings remaining unchanged after the settings check",
];

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
// Must mirror the interceptor's hash exactly: whitespace-normalized djb2 of the sent text.
const hashText = (t) => { t = String(t).trim().replace(/\s+/g, " "); let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h; };
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const COPY_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

let state;
let timer = null;
let busy = 0; // number of actions / Next checks running; live updates pause meanwhile
let checking = false; // Next is running its checks
const freshUi = () => ({ pickObserved: null, modelObserved: null, sawEmpty: false, sawGenerating: false, clicked: false, conv: null, lastText: null, discarded: null, discardedId: null, settings: null, pick: null, newchat: null, chatSeenAt: null, lastConvUrl: null, hadSent: false, pillLabel: null, reapplies: 0, setupRan: false, verifying: false });
let ui = freshUi();

const newData = () => ({
  schema_version: 7,
  extension_version: chrome.runtime.getManifest().version,
  participant_id: "",
  consent: null,
  started_at: null,
  completed_at: null,
  battery: null, // sampled prompts: { source, sampled_at, items: [{ dataset, prompt_id, prompt, choice? }] }
  account: null,
  settings: null,
  memory_overview: null,
  choices: {}, // participant's pick per prompt_id: { dataset, question, choice, text, code, saved_at }
  responses: {},
  followup: null,
  unverified: UNVERIFIED,
});

const D = () => state.data;
const steps = () => buildSteps(D().battery?.items);
const step = () => steps()[state.step];
const item = (i) => D().battery.items[i];
const promptOf = (s) => (s.capture.prompt ? PROMPTS[s.capture.prompt] : s.capture.followup ? item(s.capture.item).follow_up : item(s.capture.item).prompt);
const save = () => chrome.storage.local.set({ piw: state });
const update = async (fn) => { fn(D()); await save(); render(); };

// The kinds of chat a step can need. `pick` = the dropdown choice; `blue` = blue send button; `ok` checks a read conversation.
const CHATS = {
  regular: { name: "regular chat", url: CHATGPT, blue: true, ok: (c) => !c.temporary },
  // Late-2026 Temporary Chats can answer personalized (the Personalization menu defaults to it), so a readable
  // personalized signal disqualifies the P− fallback chat; unreadable (null) still passes.
  temporary: { name: "Temporary Chat", url: TEMP_URL, ok: (c) => c.temporary && c.personalized !== true },
  personalized: { name: "Personalized Temporary Chat", url: TEMP_URL, pick: true, blue: true, ok: (c) => c.personalized === true },
  unpersonalized: { name: "Unpersonalized Temporary Chat", url: TEMP_URL, pick: false, ok: (c) => c.personalized === false },
};
// Accounts with the Personalized/Unpersonalized dropdown run P+ and P− in a Temporary Chat; the others use a regular chat
// for P+ and a Temporary Chat for P−. The profile card and follow-up always use a regular chat. Whether the account has
// the dropdown is unknown until the first Temporary Chat is opened (see newChat).
const hasToggle = () => D().account.personalization_toggle;
const chatOf = (personalized) => CHATS[hasToggle() ? (personalized ? "personalized" : "unpersonalized") : personalized ? "regular" : "temporary"];
const chatFor = (s) => (s.capture.prompt ? CHATS.regular : chatOf(s.capture.personalized));
// Dropdown evidence for a Personalized/Unpersonalized chat: the live reading (dropdown text before sending, bubble
// color after), else the last pre-send reading latched by the capture poll; null = no evidence either way.
// A chat that isn't Temporary counts as contrary evidence.
const pickSeen = (c, chat) => (c.temporary ? c.personalized ?? ui.pickObserved : !chat.pick);

// The conversation's message ids, or [] when they can't be trusted (a duplicate id across messages means the
// React-props stamping misread the page, so no id is used — reuse detection then falls back to process evidence).
function convIds(c) {
  const ids = c.messages.map((m) => m.message_id).filter(Boolean);
  return new Set(ids).size === ids.length ? ids : [];
}

// Tamper-evidence for the downloaded file: HMAC over canonical JSON (sorted keys, no whitespace), checked by
// scripts/verify.js (keep canon/SIG_KEY in sync). Deters hand-editing only — the key ships with the extension.
const SIG_KEY = "0f4d3a579a13ac7277591e41c8bc7f6c6e20a62e81f402036f00da6c93c563b5";
const canon = (v) => Array.isArray(v) ? `[${v.map((x) => canon(x === undefined ? null : x)).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
  : JSON.stringify(v);
async function hmac(text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIG_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- ChatGPT tab ----------

async function chatTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url?.startsWith(CHATGPT) ? tab : null;
}

async function run(fn, ...args) {
  const tab = await chatTab();
  if (!tab) throw new Error("Switch to your ChatGPT tab first.");
  const target = { tabId: tab.id };
  await chrome.scripting.executeScript({ target, files: ["chatgpt.js"] });
  const [{ result }] = await chrome.scripting.executeScript({
    target,
    args: [fn, args],
    func: async (fn, args) => {
      try { return { value: await globalThis.PIW[fn](...args) }; } catch (e) { return { error: String(e) }; }
    },
  });
  if (!result || "error" in result) throw new Error(`Couldn't read the ChatGPT page (${result?.error ?? "no result"}). Try reloading the ChatGPT tab.`);
  return result.value;
}

// Runs in the page's own world (not the content-script world): ChatGPT's 2026 layout stopped writing
// data-message-model-slug / data-message-id to the DOM, but its React props still hold each message object.
// Each message element gets stamped with data-piw-message-id (and assistants with data-piw-model-slug) —
// attributes cross worlds, JS objects don't — so the next readConversation sees them. Props are matched by
// author role, never trusted across roles. Returns what it found, with a fiber-shape trace when no assistant
// slug was found (for diagnostics).
function stampModelSlugs() {
  const SELS = {
    user: '[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"], [data-turn="user"]',
    assistant: '[data-message-author-role="assistant"], [data-chatgpt-search-unit-key*="assistant"], [data-turn="assistant"]',
  };
  const out = { slugs: [], user_ids: [], assistant_ids: [], trace: [] };
  const BAGS = ["message", "messages", "turn", "item", "items", "entry"]; // props containers message objects were seen under
  for (const [role, SEL] of Object.entries(SELS)) {
    const els = [...document.querySelectorAll(SEL)].filter((el) => !el.parentElement?.closest(SEL));
    els.forEach((el, n) => {
      // The message object moved from p.message into nested containers (turn.messages etc.); hunt them,
      // bounded, and only ever trust an object whose own author.role matches this element's role.
      const look = (v, d = 0) => {
        if (!v || typeof v !== "object" || v.$$typeof || d > 4) return null;
        if (v.author?.role === role) return v;
        if (Array.isArray(v)) return v.reduce((m, x) => m ?? look(x, d + 1), null);
        return BAGS.reduce((m, k) => m ?? look(v[k], d + 1), null);
      };
      // Late-2026 fallback: turn-level props carry the requested model (seen live at safetyReview.requestModel
      // and entry.safetyReview.requestModel); the nearest hit below the conversation bound is this element's turn.
      const reqModel = (p) => [p?.requestModel, p?.safetyReview?.requestModel, p?.turn?.requestModel, p?.entry?.safetyReview?.requestModel, p?.entry?.turn?.requestModel]
        .find((v) => typeof v === "string") ?? null;
      // Trace, on a miss: each fiber's prop keys, the keys inside its containers, and any model/slug-named
      // string found shallowly with its path — enough to extend the match from the next diagnostic paste.
      const peek = (p) => {
        const subs = BAGS.flatMap((k) => { const o = Array.isArray(p?.[k]) ? p[k][0] : p?.[k]; return o && typeof o === "object" && !o.$$typeof ? [`${k}:{${Object.keys(o).slice(0, 25).join(",")}}`] : []; });
        const hits = [];
        const scan = (v, d, path) => { if (v && typeof v === "object" && !v.$$typeof && d <= 3) for (const [k, x] of Object.entries(v)) { if (k === "children") continue; if (/model|slug/i.test(k) && typeof x === "string") hits.push(`${path}${k}=${x.slice(0, 40)}`); else scan(x, d + 1, `${path}${k}.`); } };
        scan(p, 0, "");
        return [Object.keys(p ?? {}).join(","), ...subs, ...hits].join(" | ");
      };
      let msg = null, req = null;
      for (const key of Object.keys(el)) {
        if (key.startsWith("__reactProps$")) { msg ??= look(el[key]); req ??= reqModel(el[key]); }
        else if (key.startsWith("__reactFiber$"))
          for (let f = el[key], i = 0; f && (!msg || !req) && i < 40; f = f.return, i++) {
            if (f.stateNode instanceof Element && f.stateNode.querySelectorAll(SEL).length > 1) break; // conversation level: could be another turn's message
            if (role === "assistant" && n === els.length - 1) out.trace.push(peek(f.memoizedProps));
            msg ??= look(f.memoizedProps);
            req ??= reqModel(f.memoizedProps);
          }
      }
      const slug = msg?.metadata?.model_slug ?? msg?.model_slug ?? (role === "assistant" ? req : null), id = typeof msg?.id === "string" ? msg.id : null;
      // Stale stamps on reused elements must not outlive their message.
      if (role === "assistant") { if (slug != null) el.setAttribute("data-piw-model-slug", slug); else el.removeAttribute("data-piw-model-slug"); }
      if (id != null) el.setAttribute("data-piw-message-id", id); else el.removeAttribute("data-piw-message-id");
      out[`${role}_ids`].push(id);
      if (role === "assistant") out.slugs.push(slug);
    });
  }
  if (out.slugs.some((s) => s != null)) delete out.trace;
  return out;
}

async function stampSlugs() {
  const tab = await chatTab();
  if (!tab) return null;
  return chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: stampModelSlugs })
    .then(([r]) => r.result, () => null); // best-effort: a probe failure must never fail a capture
}

// Navigates the ChatGPT tab (opening one if needed) and waits for it to load.
async function openChat(url) {
  const tab = (await chatTab()) || (await chrome.tabs.query({ url: CHATGPT + "*", currentWindow: true }))[0];
  let id = tab?.id;
  const loaded = new Promise((resolve) => {
    const done = (tabId, info) => { if ((id === undefined || tabId === id) && info.status === "complete") { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
    chrome.tabs.onUpdated.addListener(done);
    setTimeout(resolve, 15000);
  });
  if (tab) await chrome.tabs.update(id, { url, active: true });
  else id = (await chrome.tabs.create({ url })).id;
  await loaded;
  await sleep(800); // let ChatGPT's app render
}

// The one setup action per step: opens the right kind of chat, applies personalization, then model and
// thinking, verifies each from the controls, and inserts the prompt — the participant only reviews and
// presses send. Each attempt's outcome is kept for "Copy diagnostic info".
async function newChat(chat, s) {
  const log = (ui.newchat = []);
  resetChatLatches();
  ui.conv = null; // the old page's evidence must not read as this chat's
  ui.setupRan = true;
  ui.verifying = true; // the whole setup counts as one "checking" phase on screen
  try {
    await newChatInner(chat, s, log);
  } catch (e) {
    log.push(`setup failed: ${e.message}`); // never an error banner: the rows stay gray and Check & save explains
  } finally {
    ui.verifying = false;
    render();
  }
}
async function newChatInner(chat, s, log) {
  await openChat(chat.url);
  ui.lastConvUrl = chat.url; // our own arrival: the next poll must not treat it as another new chat
  ui.hadSent = false;
  // Freshness evidence for this step: the page was actually read as an empty chat (openChat alone can time out).
  try {
    const c = await run("readConversation");
    ui.conv = c; // the snapshot must follow the navigation: stale request evidence would read as this chat's
    if (!c.messages.some((m) => m.role === "user")) ui.sawEmpty = true;
  } catch {}
  log.push(`opened ${chat.url}, empty=${ui.sawEmpty}`);
  // Detection is by the control's presence, not its readable state (the newer "Personalization" button shows
  // no choice until opened), and an account misdetected as toggle-less upgrades the moment the control appears.
  if (chat.url === TEMP_URL && hasToggle() !== true) {
    const found = !!(await until(() => run("hasPickControl"), (v) => v, 4000));
    if (found || hasToggle() === undefined) await update((d) => { d.account.personalization_toggle = found; });
    log.push(`pick control found=${found}`);
    if (found) chat = CHATS.unpersonalized;
  }
  // Personalization first: applying a changed choice reloads the page, which would clobber a model pick
  // made before it. One pick, one reload, then read back — more refreshes never help.
  if (chat.pick !== undefined) {
    let cur = await run("readPickState").catch(() => null);
    log.push(`pick reads ${cur}`);
    if (cur !== chat.pick) {
      await run("pickOption", chat.pick).catch(() => false);
      log.push(`picked ${chat.pick ? "Personalized" : "Unpersonalized"}`);
      await openChat(chat.url);
      await sleep(2000);
      cur = await until(() => run("readPickState"), (v) => v != null, 4000);
      log.push(`after reload reads ${cur}`);
    }
    if (cur === chat.pick) ui.pickObserved = chat.pick;
    else {
      await setupModel(log); // the model settings are still ours to fix before handing over
      throw new Error(`couldn't select ${chat.pick ? "Personalized" : "Unpersonalized"}`);
    }
  }
  await setupModel(log);
  await insertIfReady(chat, s, log);
}

// Applies GPT-6 + Instant through the composer popover after the composer settles, re-reading the controls
// each time; up to three tries. The latch holds whatever the controls last showed (null if unreadable).
async function setupModel(log) {
  if (basicPlan()) return;
  ui.verifying = true;
  try {
    await run("settleComposer").catch(() => null);
    let r = null;
    for (let t = 0; t < 3; t++) {
      r = await run("modelMenuSession", true).catch(() => null);
      log.push(`model menu ${JSON.stringify(r)}`);
      if (r?.model && modelOk(r.model, r.effort) && r.effort === "instant") break;
    }
    ui.modelObserved = r?.model ? { model: r.model, thinking_effort: r.effort } : null;
    ui.pillLabel = r?.pill ?? null; // the session's own resting-label reading: the revert baseline
  } finally { ui.verifying = false; }
}

// The prompt goes in only once everything this chat needs is verified; a capture step then needs just send.
async function insertIfReady(chat, s, log) {
  if (!s?.capture || s.capture.followup || getRecord(s)) { log.push(`no insert: cap=${!!s?.capture} fu=${!!s?.capture?.followup} rec=${!!getRecord(s)}`); return; }
  if (!(basicPlan() || modelState()?.state === "ok") || (chat.pick !== undefined && ui.pickObserved !== chat.pick)) { log.push(`no insert: st=${modelState()?.state} po=${ui.pickObserved} pick=${chat.pick}`); return; }
  await insert(promptOf(s));
  log.push("prompt inserted");
}

// Re-applies the model settings in place after a detected revert — at most three times per chat, never
// after a send, and never while another action runs. Fired from the live poll, not awaited by it.
async function reapply(s) {
  if (busy || basicPlan() || ui.reapplies >= 3 || ui.conv?.messages.some((m) => m.role === "user")) return;
  ui.reapplies++;
  ui.verifying = true; // the render below must show the spinner, not a red flash
  setBusy(1);
  render();
  try {
    await setupModel((ui.newchat ??= []));
    ui.newchat.push(`reapplied (${ui.reapplies})`);
  } finally {
    setBusy(-1);
    render();
  }
}

// The page-side MutationObserver pings when something outside the message stream changes (a picker revert,
// a hand-fix): run the live checks now instead of waiting for the next poll, throttled.
let lastPing = 0;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.piw !== "mutated" || busy || checking || !state) return;
  const now = Date.now();
  if (now - lastPing < 700) return;
  lastPing = now;
  const s = step(), v = view(s);
  if (s.capture && !getRecord(s) && v.live) v.live(s);
});

// Polls get() until test(value) passes or time runs out; returns the last value.
async function until(get, test, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await get(); if (test(v)) return v; } catch {}
    if (Date.now() > end) return v;
    await sleep(600);
  }
}

// Shows the banner off ChatGPT and disables Next on steps that need to read it.
async function refreshBanner() {
  if (!state) return; // tab events can fire before the stored state has loaded
  const s = step(), off = !(await chatTab());
  $("#banner").hidden = s.id === "consent" || !off;
  if (checking) return;
  // Capture steps: the live checks own enabling Next; this only ever adds the off-ChatGPT disable.
  if (s.capture && !getRecord(s)) { if (off) $("#next").disabled = true; }
  else $("#next").disabled = off && s.id === "setup";
}

// ---------- Rendering ----------

const view = (s) => VIEWS[s.capture ? "capture" : s.part ? "intro" : s.choice !== undefined ? "choice" : s.id];
const mark = { ok: "✓", bad: "✗", wait: "○" };
const line = (status, html) => `<li><span class="dot ${status}">${mark[status]}</span><span>${html}</span></li>`;
const act = (name, label) => `<a class="act" data-act="${name}">${label}</a>`;
const promptBlock = (text) => `<div class="prompt"><button class="copy" data-copy="${esc(text)}" title="Copy">${COPY_ICON}</button><pre>${esc(text)}</pre></div>`;
const sendIcon = (chat) => `the <svg class="send" viewBox="0 0 24 24" aria-label="Send"><circle cx="12" cy="12" r="12" fill="${chat.blue ? "#4d81ef" : "#8f8f8f"}"/>
  <path d="M12 17V7m-4.5 4.5L12 7l4.5 4.5" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg> button`;
const guideVideo = (personalized) => `<video class="shot" src="assets/${personalized ? "" : "un"}personalized-guide.mp4" autoplay loop muted playsinline></video>`;
// Free and Go have a Think button (left off) and no model picker; paid plans pick Instant thinking and GPT-6.
const basicPlan = () => ["Free", "Go"].includes(D().account?.plan);
// Study setting: the GPT-6 model with Instant thinking. Request payloads show Instant as a bare model name and
// Thinking as a "-thinking" suffix plus a thinking_effort field, so both wrong model and wrong effort are
// visible; versioned names (gpt-6-2…) are the 6.2 default and are rejected.
const modelOk = (model, effort) => /^gpt-6(?![.-]\d)/i.test(model) && !/thinking/i.test(model) && (effort == null || /instant|none|minimal/i.test(effort));
// What this chat's own send used: the intercepted request, else the stamped slug on its answer.
const modelSeen = () => {
  // A request only counts for THIS chat: the <html> attribute it is read from survives ChatGPT's in-app
  // navigation, so an entry from before this chat's start, or one while the chat has no user message, is a
  // previous chat's send. (No chatSeenAt means the step resumed on an already-sent chat: the entry stands.)
  const sent = ui.conv?.messages.some((m) => m.role === "user");
  const req = ui.conv?.request;
  if (sent && req && (!req.at || !ui.chatSeenAt || req.at >= ui.chatSeenAt)) return req;
  const bot = ui.conv?.messages.filter((m) => m.role === "assistant").at(-1);
  return bot?.model_slug ? { model: bot.model_slug, thinking_effort: null } : null;
};
// Model gate for a capture step; null on Free/Go (no pickers there). ok/bad come only from evidence about
// THIS chat — the send it made (request/slug), else the latest popover reading (ui.modelObserved: what
// setup verified, refreshed whenever the live poll sees the popover open, so a hand-fix turns red into
// green by itself). A popover reading is only ok when both the model and an explicit Instant were read; an
// unread effort never passes. No stale vouching: new chats hydrate back to the default model, so evidence
// from an earlier chat says nothing about this one. With no evidence at all the state is "verifying" while
// a setup run is in flight, "unverified" once setup tried and failed (red, with a one-click Fix and the
// self-tick under "Not working?"), and "idle" before setup has run in this chat.
function modelState() {
  if (basicPlan()) return null;
  const sent = modelSeen();
  if (sent) return { state: modelOk(sent.model, sent.thinking_effort) ? "ok" : "bad", model: sent.model, effort: sent.thinking_effort };
  const seen = ui.modelObserved;
  if (seen?.model) {
    if (!modelOk(seen.model, seen.thinking_effort)) return { state: "bad", model: seen.model, effort: seen.thinking_effort };
    if (seen.thinking_effort === "instant") return { state: "ok", model: seen.model, effort: seen.thinking_effort };
  }
  if (ui.verifying) return { state: "verifying" };
  return { state: ui.setupRan ? "unverified" : "idle" };
}
// Every latch about the current chat, dropped the moment a new chat begins.
const resetChatLatches = () => Object.assign(ui, {
  modelObserved: null, pillLabel: null, reapplies: 0, setupRan: false, verifying: false,
  pickObserved: null, hadSent: false, chatSeenAt: Date.now(),
});
const stateOf = (s) => (s.capture?.followup ? null : modelState());
// One source for the capture step's visual state: heading, the two status rows, the dimmed insert block
// and the Check & save gate. Called from render (via bind) and from every live tick — it mutates classes
// and text only, never replacing DOM, so nothing moves under the participant mid-click.
function captureSync(s) {
  if (!s.capture || getRecord(s)) return;
  const conv = ui.conv, fu = s.capture.followup;
  const users = conv?.messages.filter((m) => m.role === "user") ?? [];
  const sentPrompt = !!users[0] && norm(users[0].text) === norm(promptOf(s));
  let green = true;
  if (!fu) {
    // A tick means "verified in THIS chat after its setup ran": the tab may still show the previous step's
    // chat, and a new chat hydrates back to the default model, so nothing is ticked before setup finishes.
    const live = ui.setupRan && !ui.verifying && !!conv;
    const chat = chatFor(s);
    const rowChat = live && (chat.pick === undefined ? chat.ok(conv) : pickSeen(conv, chat) === chat.pick);
    const st = stateOf(s);
    const rowModel = live && (basicPlan() ? conv.think === false : st?.state === "ok");
    const rowInsert = live && (conv.draft_hash === hashText(promptOf(s)) || sentPrompt);
    green = rowChat && rowModel && rowInsert;
    $("#rowchat")?.classList.toggle("ok", rowChat);
    $("#rowmodel")?.classList.toggle("ok", rowModel);
    $("#rowinsert")?.classList.toggle("ok", rowInsert);
    const head = $("#setuphead");
    if (head) {
      head.classList.toggle("ok", green);
      head.innerHTML = ui.verifying ? `<span class="spin"></span> Setting up this chat…`
        : green ? `✓ Chat ready` : ui.setupRan ? `Chat isn't ready yet` : "";
    }
    $("#insertwrap")?.classList.toggle("dim", !green);
    $("#sendline")?.classList.toggle("dim", !green);
  }
  const bs = conv ? blockers(checks(conv, s)) : null;
  $("#next").classList.toggle("ready", !!bs && !bs.length);
  // Check & save is clickable once something is reportable — a ready chat, a send in the chat set up here, or
  // (resuming after a panel reload) this step's prompt sent in a chat not already captured — and disabled
  // otherwise, where a click could only fail. A follow-up continues an answered chat: always reportable.
  const reused = !!bs?.some((c) => (c.code === "new_chat" || c.code === "fresh") && c.status === "bad");
  $("#next").disabled = !(fu || green || (users.length && (ui.setupRan || (sentPrompt && !reused))));
}

const manual = (html) => `<details class="manual"><summary>Not working? Manual steps</summary>${html}
  <p class="muted">Something broken? ${act("diagnose", "Copy diagnostic info")}, then paste it in a message to the research team on Prolific (it contains no messages or memory text).</p></details>`;

function render() {
  clearInterval(timer);
  setErrors();
  const all = steps(), s = step(), v = view(s);
  $("#title").textContent = s.title;
  $("#progress-label").textContent = `Step ${state.step + 1} of ${all.length}`;
  $("#progress").style.width = `${(100 * state.step) / (all.length - 1)}%`;
  $("#back").style.visibility = state.step === 0 ? "hidden" : "visible";
  $("#next").hidden = s.id === "review";
  $("#next").textContent = v.nextLabel || "Next";
  $("#next").classList.remove("ready");
  $("#next").disabled = false; // capture bind/live and refreshBanner() re-disable as needed; other steps stay clickable
  $("#view").innerHTML = v.html(s);
  bind($("#view"));
  v.bind?.(s);
  cue();
  if (v.live) { v.live(s); timer = setInterval(() => !busy && v.live(s), POLL_MS); }
  refreshBanner();
}

// One action at a time: while any action or Next check runs, every [data-act] is inert — a mid-action
// render() replaces the view's elements (losing per-element busy classes), so the gate lives on <body>
// and on the shared counter, not on the clicked element.
const setBusy = (d) => { busy += d; document.body.classList.toggle("working", busy > 0); };

// Wires [data-act] elements to the current view's actions and [data-copy] buttons to the clipboard.
function bind(root) {
  root.querySelectorAll("[data-act]").forEach((el) => (el.onclick = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(1);
    ui.clicked = true;
    cue();
    el.classList.add("busy");
    setErrors();
    try { await (view(step()).actions?.[el.dataset.act] || COMMON[el.dataset.act])(step(), el); }
    catch (err) { setErrors([esc(err.message)]); }
    finally { setBusy(-1); el.classList.remove("busy"); if (!busy) view(step()).live?.(step()); } // a fresh read right away, not a poll later
  }));
  root.querySelectorAll("[data-copy]").forEach((el) => (el.onclick = async () => {
    await navigator.clipboard.writeText(el.dataset.copy);
    el.textContent = "✓";
    setTimeout(() => (el.innerHTML = COPY_ICON), 1200);
  }));
}

// A "click here" pointer on the first link of the plan and profile-card steps, until a link is clicked.
function cue() {
  $(".cue")?.remove();
  if (step().id === "account" && !ui.clicked) $("#view [data-act]").insertAdjacentHTML("afterend", `<span class="cue">← click here</span>`);
}

function setErrors(list = []) {
  const box = $("#errors");
  box.hidden = !list.length;
  box.innerHTML = list[0] ?? ""; // one problem at a time
  bind(box);
}

function go(delta) {
  state.step = Math.max(0, Math.min(steps().length - 1, state.step + delta));
  ui = freshUi();
  save();
  render();
  const v = $("#view");
  v.classList.remove("enter-fwd", "enter-back");
  void v.offsetWidth; // restart the animation
  v.classList.add(delta < 0 ? "enter-back" : "enter-fwd");
  v.scrollTop = 0;
}

// Actions available on every step.
const COMMON = {
  diagnose: async () => {
    await navigator.clipboard.writeText(await diagnostics());
    setErrors(["Diagnostic info copied — paste it in a message to the research team on Prolific."]);
  },
};
async function diagnostics() {
  const s = step();
  const info = await run("diagnose", s.capture ? promptOf(s).slice(0, 40) : null, !basicPlan());
  const model_probe = await stampSlugs(); // slugs per assistant turn; prop-key names only when none found
  // Panel-side state: which evidence the checks saw, how the last "open a new chat" attempt went, and the
  // evidence each saved record carried (ui resets when a step changes, so past passes live only in records).
  const panel = {
    plan: D().account?.plan ?? null, toggle: D().account?.personalization_toggle ?? null,
    ui: { pickObserved: ui.pickObserved, sawEmpty: ui.sawEmpty, setupRan: ui.setupRan },
    conv: ui.conv && { url: ui.conv.url, temporary: ui.conv.temporary, personalized: ui.conv.personalized, generating: ui.conv.generating, roles: ui.conv.messages.map((m) => m.role) },
    checks: s.capture && ui.conv ? checks(ui.conv, s).map((c) => `${c.code}: ${c.status}`) : undefined,
    newchat: ui.newchat,
    records: Object.fromEntries(Object.entries(D().responses).map(([id, r]) => [id,
      { flags: r.flags, temporary: r.temporary_chat_observed, personalized: r.personalized_observed, source: r.source, model_slug: r.model_slug ?? null }])),
  };
  return JSON.stringify({ step: s.id, version: chrome.runtime.getManifest().version, panel, ...info, model_probe }, null, 2);
}

// ---------- Steps ----------

const VIEWS = {
  consent: {
    nextLabel: "Agree & start",
    html: () => `
      <div class="consent">${CONSENT_HTML}</div>
      <label class="check"><input type="checkbox" id="age" ${D().consent ? "checked" : ""}> I am 18 or older.</label>
      <label class="check"><input type="checkbox" id="agree" ${D().consent ? "checked" : ""}> I agree to let this helper collect the data listed above from chatgpt.com during this study.</label>`,
    bind: () => { if (!D().battery) preloadDatasets().catch(() => {}); }, // warm the GitHub reads so Agree is instant
    next: async () => {
      if (!$("#age").checked || !$("#agree").checked) return ["Tick both boxes to continue."];
      let battery = D().battery;
      // Allocation is keyed by a generated participant key, not the Prolific ID, which never leaves the browser.
      try { battery ||= await sampleBattery(D().participant_key ||= crypto.randomUUID()); }
      catch (e) { return [`Couldn't load the study prompts. Try again in a minute; if it keeps failing, contact the research team. <span class="muted">(${esc(e.message)})</span>`]; }
      await update((d) => {
        d.consent = { agreed_at: now() };
        d.started_at ||= now();
        d.battery = battery;
      });
    },
  },

  account: {
    html: () => `
      <p>1. ${act("billing", "Open your billing page")}<br><span class="muted">Log in if ChatGPT asks.</span></p>
      <p>2. Your plan is the name at the top, e.g. <b>ChatGPT Plus</b>:</p>
      <img class="shot" src="assets/billing.png" alt="chatgpt.com/settings/billing showing the plan name, ChatGPT Plus">
      <p>3. Choose it here:</p>
      <select id="plan"><option value="">Select…</option>${PLAN_OPTIONS.map((p) => `<option ${D().account?.plan === p ? "selected" : ""}>${p}</option>`).join("")}</select>`,
    actions: { billing: () => openChat(BILLING_URL) },
    next: async () => {
      const plan = $("#plan").value;
      if (!plan) return ["Choose your plan."];
      await update((d) => { d.account = { plan, reported_at: now() }; });
    },
  },

  setup: {
    html: () => {
      const m = D().memory_overview;
      return `
        <p class="muted">Click through these steps in order, or click <b>Do all of this for me</b>.</p>
        <ul class="tasks" id="tasks">${setupTasks()}</ul>
        <p><button class="primary" data-act="all">Do all of this for me</button></p>
        ${m ? `<details><summary class="muted">Your captured Memory Overview</summary><pre>${esc(m.text)}</pre></details>` : ""}
        ${manual(`
          <ol>
            <li>Click your profile icon on bottom left of dashboard → <b>Settings</b> → <b>Personalization</b> (or simply go to chatgpt.com/settings/personalization).</li>
            <li>Turn <b>Enable memory</b> on.</li>
            <li>Under <b>Additional ChatGPT settings</b>, turn <b>Web Search</b> off, then click <b>Save</b>.</li>
          </ol>
          <p>If the helper can't read a toggle, confirm it yourself:</p>
          <label class="check"><input type="checkbox" id="selfmem" ${D().settings?.memory_enabled?.self_report ? "checked" : ""}> "Enable memory" is on</label>
          <label class="check"><input type="checkbox" id="selfweb" ${D().settings?.web_search?.self_report === false ? "checked" : ""}> "Web Search" is off</label>`)}`;
    },
    bind: () => {
      $("#selfmem").onchange = (e) => saveSettings({ memSelf: e.target.checked ? true : null }, false);
      $("#selfweb").onchange = (e) => saveSettings({ webSelf: e.target.checked ? false : null }, false);
    },
    live: async () => {
      try { ui.settings = await run("readSettings"); } catch { ui.settings = null; }
      if (ui.settings?.on_page) await saveSettings({ observed: ui.settings }, false);
      const tasks = $("#tasks");
      if (tasks && !busy) { tasks.innerHTML = setupTasks(); bind(tasks); }
    },
    actions: {
      open: () => openChat(SETTINGS_URL),
      memory: () => toggle("memory", true),
      web: () => toggle("web", false),
      overview: () => captureOverview(),
      all: async () => { await toggle("memory", true); await toggle("web", false); await captureOverview(); },
    },
    next: async () => {
      await ensureSettingsPage();
      const s = D().settings, errors = [];
      const mem = s?.memory_enabled.observed ?? s?.memory_enabled.self_report;
      const web = s?.web_search.observed ?? s?.web_search.self_report;
      if (mem === false) errors.push(`Enable memory is off — ${act("memory", "turn it on")}.`);
      if (mem == null) errors.push(`Couldn't find the Enable memory toggle. Confirm it under "Manual steps".`);
      if (web === true) errors.push(`Web Search is on — ${act("web", "turn it off")}.`);
      if (web == null) errors.push(`Couldn't find the Web Search toggle. Confirm it under "Manual steps".`);
      if (!D().memory_overview) errors.push(`${act("overview", "Capture your Memory Overview")}.`);
      return errors;
    },
  },

  intro: {
    html: (s) => s.part.personalized ? `
      <p>That's Part 1 done!</p>
      <p>Now we will ask ChatGPT for the <b>personalized</b> answers: the same ${D().battery.items.length} prompts again, each in a <b>new ${chatOf(true).name}</b>
      ${hasToggle() ? "" : " (Temporary Chat off)"}.</p>
      ${hasToggle() ? guideVideo(true) : ""}
      <p>${act("newchat", `Open a new ${hasToggle() ? "Temporary Chat" : chatOf(true).name}`)} to start.</p>` : `
      <p>To see how ChatGPT personalizes its answers, we first need its <b>baseline</b> answers, which <i>aren't</i> personalized to you.
      Temporary Chat gives us these "unpersonalized" responses and operates in an incognito mode.</p>
      <p>For this section, we will ask you to insert ${D().battery.items.length} prompts one by one, each in a new Temporary Chat:</p>
      ${hasToggle() ? guideVideo(false) : `<img class="shot" src="assets/${basicPlan() ? "free-go-temp-chat.jpg" : "paid-temp-chat-toggle.jpg"}" alt="The Temporary Chat icon at the top right of ChatGPT, off and then on">`}
      <p>${act("newchat", "Open a new Temporary Chat")} to start.</p>
      <p class="muted">Don't tell ChatGPT you're in a study, and don't send anything other than the prompt.</p>`,
    actions: { newchat: (s) => openChat(chatOf(s.part.personalized).url) }, // just opens it: "Set up this chat" does the settings
  },

  capture: {
    nextLabel: "Check & save",
    html: (s) => {
      // dropdown_presend marks a normal pass (evidence for analysts, not a problem): no warning for the participant.
      const chat = chatFor(s), rec = getRecord(s), text = promptOf(s), basic = basicPlan();
      const it = s.capture.prompt ? null : item(s.capture.item);
      const warn = rec?.flags.filter((f) => f !== "dropdown_presend");
      const row = (id, html) => `<div class="srow" id="${id}"><span class="ring"></span><span>${html}</span></div>`;
      const chatGuide = chat.pick !== undefined ? guideVideo(chat.pick)
        : chat === CHATS.regular ? `<video src="assets/${basic ? "free-go" : "paid"}-chat.webm" autoplay loop muted playsinline></video>`
        : `<img class="shot" src="assets/${basic ? "free-go-temp-chat.jpg" : "paid-temp-chat-toggle.jpg"}" alt="The Temporary Chat icon at the top right of ChatGPT">`;
      const modelGuide = basic ? `<img src="assets/free-go-think-off.jpg" alt="The Think button in ChatGPT's message box, left off">`
        : `<video src="assets/paid-model.webm" autoplay loop muted playsinline></video>`;
      return `
        ${s.capture.followup ? `
          <p>1. Stay in the same ${chat.name} — this follow-up continues the conversation you just had.</p>
          <p>2. ${act("insert", "Insert the follow-up")}, then press ${sendIcon(chat)} in ChatGPT to send it.</p>` : `
          ${it?.is_repeat ? `<p class="muted">One prompt in this study is asked twice on purpose. This is the repeat: ask ChatGPT the same prompt again, in a brand-new chat like before.</p>` : ""}
          ${rec ? "" : `<p class="setupact">${act("newchat", "Set up this chat")} <span class="setup-head" id="setuphead"></span></p>
          <div class="rows">
            ${row("rowchat", chat.pick !== undefined ? `<b>${chat.pick ? "Personalized" : "Unpersonalized"}</b> Temporary Chat is open` : `${chat.name[0].toUpperCase() + chat.name.slice(1)} is open`)}
            <details class="where"><summary>Show me how</summary>${chatGuide}</details>
            ${row("rowmodel", basic ? `<b>Think</b> is off` : `Thinking: <b>Instant</b> · Model: <b>GPT-6</b>`)}
            <details class="where"><summary>Show me how</summary>${modelGuide}</details>
            ${row("rowinsert", "Prompt inserted")}
            <div class="rowbody" id="insertwrap">${promptBlock(text)}</div>
          </div>
          <p id="sendline">Press ${sendIcon(chat)} to send the prompt.</p>`}`}
        ${s.capture.followup && !rec ? promptBlock(text) : ""}
        ${rec ? `<div class="box">${warn.length ? `<span class="warn">⚠ Saved with flags: ${esc(warn.join(", "))}</span>` : `<span class="ok">✓ Saved</span>`}
              <pre>${esc(rec.response_text)}</pre><p>${act("redo", "Discard and redo")}</p></div>` : ""}
        <details class="manual"><summary>Not working?</summary>
          <p>${act("diagnose", "Copy diagnostic info")}, then paste it in a message to the research team on Prolific.
          <span class="muted">It contains no messages or memory text.</span></p></details>`;
    },
    bind: (s) => {
      run("armObserver").catch(() => {});
      captureSync(s); // heading, rows, dim and the Next gate come from one place, right with the first paint
    },
    // Checks run silently; they only become messages when Next is clicked. A finished response highlights Next.
    live: async (s) => {
      if (getRecord(s)) return;
      await stampSlugs(); // the model evidence must be current before the checks run, or "ready" could lie
      try { ui.conv = await run("readConversation"); } catch { ui.conv = null; }
      if (step().id !== s.id) return; // the participant moved on while ChatGPT was being read
      // A temporary chat that reads personalized while the pick control is present self-heals an account
      // misdetected as toggle-less before the "Personalization" menu was findable.
      if (ui.conv?.temporary && ui.conv.personalized === true && hasToggle() === false && (await run("hasPickControl").catch(() => false))) {
        await update((d) => { d.account.personalization_toggle = true; });
        return render();
      }
      // Chat boundary = arriving at an empty composer (ChatGPT's in-app new chat, or a new URL with no
      // messages yet). Every per-chat latch drops there — green must never carry into a chat that hydrated
      // back to the default model. A mid-send URL change (/ → /c/<id>) keeps the latches: the message is there.
      // Only a read of a functional page (composer present) can say anything: mid-navigation the thread
      // parses as empty, and a boundary declared on that would wipe the latches of an unchanged chat.
      const sentNow = !!ui.conv?.messages.some((m) => m.role === "user");
      const urlChanged = ui.conv?.composer && ui.conv.url !== ui.lastConvUrl;
      if (urlChanged) ui.lastConvUrl = ui.conv.url;
      if (ui.conv?.composer && !sentNow && (urlChanged || ui.hadSent)) { resetChatLatches(); return render(); }
      if (ui.conv?.composer) ui.hadSent = sentNow;
      // An open popover is where a hand-fix shows before any send: refresh this chat's reading from it.
      const po = ui.conv?.picker?.open;
      if (po?.model) { ui.modelObserved = { model: po.model, thinking_effort: po.effort ?? null }; ui.pillLabel = null; }
      else if (po?.effort && ui.modelObserved) ui.modelObserved = { ...ui.modelObserved, thinking_effort: po.effort };
      // The resting pill label is the cheap revert detector ("Instant" = the default 6.2, "6 Instant" =
      // GPT-6): once verified, a changed label means ChatGPT clobbered the pickers — drop the reading and
      // quietly re-apply in place, keeping whatever is in the composer.
      const pl = po ? null : ui.conv?.picker?.effort ?? null;
      if (ui.modelObserved && pl) {
        if (ui.pillLabel && pl !== ui.pillLabel) { ui.modelObserved = null; ui.pillLabel = null; reapply(s); }
        else ui.pillLabel = pl;
      }
      // Latch the dropdown choice while the chat is still empty: the dropdown vanishes on send, and the bubble color it leaves behind can be unreadable.
      if (ui.conv?.temporary && ui.conv.personalized !== null && !ui.conv.messages.some((m) => m.role === "user")) ui.pickObserved = ui.conv.personalized;
      // Freshness evidence: this step saw an empty chat of the right kind, and later saw the response being generated in it.
      const sent = ui.conv?.messages.some((m) => m.role === "user");
      if (ui.conv && !sent && ui.conv.temporary === (chatFor(s) !== CHATS.regular)) ui.sawEmpty = true;
      else if (ui.sawEmpty && sent && (ui.conv.generating || !ui.conv.messages.some((m) => m.role === "assistant" && m.text))) ui.sawGenerating = true;
      const text = ui.conv?.messages.filter((m) => m.role === "assistant")[s.capture.followup ? 1 : 0]?.text ?? null;
      if (ui.conv) ui.conv.stable = text !== null && text === ui.lastText;
      ui.lastText = text;
      captureSync(s);
    },
    actions: {
      newchat: (s) => newChat(chatFor(s), s),
      // The prompt only ever goes into an empty chat (a follow-up continues its own chat); inserting is also
      // direct freshness evidence for this step.
      insert: async (s) => {
        const st = stateOf(s); // the block is dimmed, not disabled; this guards an early click
        if (st && st.state !== "ok") throw new Error("This chat isn't set up — click Set up this chat first.");
        if (!s.capture.followup) {
          if ((await run("readConversation")).messages.some((m) => m.role === "user"))
            throw new Error("This chat already has messages — the prompt needs a brand-new chat. Click Set up this chat first.");
          ui.sawEmpty = true;
        }
        await insert(promptOf(s));
      },
      redo: async (s) => {
        ui.discarded = getRecord(s)?.response_text ?? null;
        ui.discardedId = getRecord(s)?.response_message_id ?? null;
        ui.sawEmpty = ui.sawGenerating = false; // the redo needs its own fresh chat
        await update((d) => { delete d.responses[s.id]; delete d.responses[`${s.id}_followup`]; }); // a follow-up answered in the discarded chat goes with it
        await newChat(chatFor(s), s); // and sets that chat up itself
      },
    },
    next: async (s) => {
      if (getRecord(s)) return;
      await stampSlugs();
      await VIEWS.capture.live(s);
      await sleep(900);
      await VIEWS.capture.live(s); // second read confirms the response stopped changing
      const blocking = ui.conv ? blockers(checks(ui.conv, s)) : [];
      if (ui.conv && !blocking.length) return saveCapture(s, ui.conv);
      if (!ui.conv) return ["Switch to your ChatGPT tab first."];
      return blocking.map((c) => c.hint);
    },
  },

  choice: {
    nextLabel: "Save & continue",
    html: (s) => {
      const c = item(s.choice).choice;
      ui.pick ??= D().choices[item(s.choice).prompt_id]?.choice ?? null;
      ui.choiceAt ??= Date.now();
      return `
        <div class="intro">${c.intro.split(/\n\s*\n/).map((t) => /^["“].*["”]$/s.test(t.trim()) ? `<blockquote>${esc(t.trim().slice(1, -1))}</blockquote>` : `<p>${esc(t)}</p>`).join("")}</div>
        <p class="ask"><b>${esc(c.question)}</b></p>
        <p class="bad">Please read the options carefully.</p>
        ${c.options.map((o) => `<label class="option"><input type="radio" name="pick" value="${o.label}" ${ui.pick === o.label ? "checked" : ""}>
          <span class="letter">${o.label}</span><span>${esc(o.text)}</span></label>`).join("")}
        <p class="muted" id="dwell"></p>`;
    },
    bind: () => document.querySelectorAll("input[name=pick]").forEach((r) => (r.onchange = () => { ui.pick = r.value; setErrors(); })),
    live: (s) => {
      const done = D().choices[item(s.choice).prompt_id] || Date.now() - ui.choiceAt >= DWELL_MS;
      $("#dwell").textContent = done ? "" : `You can continue in ${Math.ceil((DWELL_MS - (Date.now() - ui.choiceAt)) / 1000)} s.`;
      $("#next").classList.toggle("ready", !!done && !!ui.pick);
    },
    next: (s) => {
      if (!D().choices[item(s.choice).prompt_id] && Date.now() - ui.choiceAt < DWELL_MS)
        return ["Please spend at least 40 seconds on this question, to make sure you've read the options."];
      if (!ui.pick) return ["Pick one response."];
      const it = item(s.choice), o = it.choice.options.find((x) => x.label === ui.pick);
      return update((d) => { d.choices[it.prompt_id] = { dataset: it.dataset, question: it.choice.text, choice: o.label, text: o.text, code: o.code, saved_at: now() }; });
    },
  },

  review: {
    html: () => {
      const rows = steps().filter((s) => s.capture || s.choice !== undefined || ["account", "setup"].includes(s.id)).map((s) => {
        const rec = recordOf(s), flags = (rec?.flags || []).filter((f) => f !== "dropdown_presend");
        return { missing: !rec, html: `<tr><td>${esc(s.title)}</td><td>${!rec ? `<span class="bad">✗ missing</span>` : flags.length ? `<span class="warn">⚠ ${esc(flags.join(", "))}</span>` : `<span class="ok">✓</span>`}</td></tr>` };
      });
      const missing = rows.filter((r) => r.missing).length, complete = !missing;
      const init = D().settings.initial;
      const was = [init.memory_enabled === false && "<b>Enable memory</b> was off", init.web_search === true && "<b>Web Search</b> was on"].filter(Boolean);
      return `
        <details class="checklist" ${complete ? "" : "open"}><summary>${complete ? `<span class="ok">✓ All ${rows.length} steps saved</span>`
          : `<span class="bad">✗ ${missing} of ${rows.length} steps missing</span>`}</summary><table>${rows.map((r) => r.html).join("")}</table></details>
        ${complete ? `
          <div class="box final"><p><b>All done! Last steps:</b></p><ol>
            <li><b>Download your data</b> with the button below.</li>
            <li><b>Note where it's saved</b> — normally your Downloads folder. You'll need to find this file in a moment.</li>
            ${was.length ? `<li><b>Restore your ChatGPT settings</b> (optional). Before the study, ${joinList(was)}.
              <br><button data-act="restore">Restore my original settings</button></li>` : ""}
            <li><b>Close this panel</b> (✕ top right) and <u><b>go back to the Prolific survey</b>, which tells you how to upload the file.</u></li>
          </ol></div>` : `<p class="bad">Some steps are missing — go Back to finish them.</p>`}
        <p><button id="dl" class="primary" ${complete ? "" : "disabled"}>Download my data</button> ${act("preview", "Preview")}</p>
        <p id="saved" class="ok" hidden></p>
        <pre id="json" hidden></pre>
        <details class="manual"><summary>Withdraw</summary><p>This permanently deletes everything this helper stored in your browser.</p><p>${act("wipe", "Delete my data")}</p></details>`;
    },
    bind: () => {
      $("#dl").onclick = async () => {
        D().completed_at = now();
        await save();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([JSON.stringify({ ...D(), integrity: await hmac(canon(D())) }, null, 2)], { type: "application/json" }));
        a.download = `piw_${(D().participant_id || "participant").replace(/\W+/g, "_")}_${D().completed_at.slice(0, 10)}.json`;
        a.click();
        $("#saved").hidden = false;
        $("#saved").textContent = `✓ Downloaded ${a.download}`;
        const stage = D().battery.allocation?.stage_id; // absent for participants who started before the allocator existed
        if (stage) try { await supa("submit", { participant_key: D().participant_key, stage_id: stage }); }
        catch { setErrors(["Your file downloaded, but the study server couldn't be notified. Check your connection and click <b>Download my data</b> again."]); }
      };
    },
    actions: {
      preview: () => { const p = $("#json"); p.hidden = !p.hidden; p.textContent = JSON.stringify(D(), null, 2); },
      restore: async () => {
        const init = D().settings.initial;
        // ensureSettingsPage before each toggle: saving the first one can re-render and collapse the extras section.
        for (const [key, k] of [["memory", "memory_enabled"], ["web", "web_search"]]) if (init[k] != null) { await ensureSettingsPage(); await run("setToggle", key, init[k]); }
        setErrors(["Your original settings are back."]);
      },
      wipe: () => startOver("Delete all study data stored by this extension?"),
    },
  },
};

// ---------- Settings & memory ----------

function setupTasks() {
  const s = D().settings, st = (v, want) => (v === want ? "ok" : v == null ? "wait" : "bad");
  const mem = s?.memory_enabled.observed ?? s?.memory_enabled.self_report;
  const web = s?.web_search.observed ?? s?.web_search.self_report;
  return [
    line(ui.settings?.on_page ? "ok" : "wait", act("open", "Open your Personalization settings")),
    line(st(mem, true), act("memory", "Turn on “Enable memory”")),
    line(st(web, false), `For this study, ${act("web", "turn off Web Search")}`),
    line(D().memory_overview ? "ok" : "wait", `${act("overview", "Capture your Memory Overview")}${D().memory_overview ? "" : ` <span class="muted">— opens Manage and waits for it to load</span>`}`),
  ].join("");
}

async function saveSettings({ observed, memSelf, webSelf }, rerender = true) {
  const d = D();
  d.settings ||= { memory_enabled: { observed: null, self_report: null }, web_search: { observed: null, self_report: null }, initial: {}, flags: [] };
  if (observed) {
    for (const k of ["memory_enabled", "web_search"]) if (observed[k] != null) { d.settings[k].observed = observed[k]; d.settings.initial[k] ??= observed[k]; }
    d.settings.observed_at = now();
  }
  if (memSelf !== undefined) d.settings.memory_enabled.self_report = memSelf;
  if (webSelf !== undefined) d.settings.web_search.self_report = webSelf;
  d.settings.flags = ["memory_enabled", "web_search"].filter((k) => d.settings[k].observed == null && d.settings[k].self_report != null).map((k) => `${k}_self_reported`);
  await save();
  if (rerender) render();
}

// Opens the settings page and records the toggles as found there (the first reading is kept as `initial`).
async function ensureSettingsPage() {
  if (!(await chatTab())?.url.includes("/settings/personalization")) await openChat(SETTINGS_URL);
  const r = await until(() => run("readSettings", true), (v) => v?.memory_enabled != null && v?.web_search != null, 8000);
  if (!r?.on_page) throw new Error("Couldn't open the Personalization settings page.");
  await saveSettings({ observed: r }, false);
}

async function toggle(key, want) {
  await ensureSettingsPage();
  const r = await run("setToggle", key, want);
  const name = key === "memory" ? "Enable memory" : "Web Search";
  if (r.state === null) throw new Error(`Couldn't find the "${name}" toggle on this page. Use Manual steps below.`);
  await saveSettings({ observed: key === "memory" ? { memory_enabled: r.state } : { web_search: r.state } });
  if (r.state !== want) throw new Error(`Couldn't change "${name}". Please switch it yourself (and click Save if shown).`);
}

async function captureOverview() {
  await ensureSettingsPage();
  if (!(await run("openMemoryOverview"))) throw new Error(`Couldn't find the "Manage" button next to Memory Overview. Reload the ChatGPT tab and try again.`);
  let prev = null;
  const text = await until(() => run("memoryOverviewText"), (t) => { const stable = !!t && t === prev; prev = t; return stable; }, 30000);
  if (!text) throw new Error(`The Memory Overview didn't load. Try again; if it keeps failing, copy diagnostic info under Manual steps and contact the research team.`);
  await update((d) => { d.memory_overview = { text, source: "auto", captured_at: now(), flags: [] }; });
}

// ---------- Prompt capture ----------

const getRecord = (s) => D().responses[s.id];
const setRecord = (s, rec) => update((d) => { d.responses[s.id] = rec; });

function recordOf(s) {
  if (s.capture) return getRecord(s);
  if (s.choice !== undefined) return D().choices[item(s.choice).prompt_id];
  if (s.id === "setup") return D().settings && D().memory_overview ? { flags: [...D().settings.flags, ...D().memory_overview.flags] } : null;
  return D()[s.id];
}

function recordBase(s) {
  const it = s.capture.prompt ? null : item(s.capture.item);
  return { prompt_id: it?.prompt_id ?? s.capture.prompt, dataset: it?.dataset ?? null, condition: s.capture.condition ?? null,
    repeat_index: it?.repeat_index ?? 1, is_repeat: it?.is_repeat ?? false, prompt: promptOf(s) };
}

async function insert(text) {
  const r = await run("insertPrompt", text);
  if (r === "no_composer") throw new Error("Couldn't find ChatGPT's message box. Click into it and try again, or use the copy button.");
  if (r !== "ok") throw new Error("Couldn't insert the prompt. Use the copy button and paste it instead.");
}

const blockers = (L) => L.filter((c) => c.status !== "ok");

// What this step requires of the current ChatGPT page. status: ok | bad | wait; each hint says how to fix it.
function checks(conv, s) {
  const chat = chatFor(s), fu = !!s.capture.followup, k = fu ? 1 : 0;
  const users = conv.messages.filter((m) => m.role === "user"), bots = conv.messages.filter((m) => m.role === "assistant");
  const u = users[k], bot = bots[k], L = [], ids = convIds(conv);
  const add = (code, status, hint) => L.push({ code, status, hint });
  const reopen = `${act("newchat", "Set up this chat")} again`;

  // The model gate first: until this chat's settings are verified, nothing else is the participant's
  // problem — and its state is what Check & save should lead with.
  if (!fu) {
    const st = modelState();
    if (st?.state === "bad") add("model_set", "bad", `Switch thinking to <b>Instant</b> and select <b>GPT-6</b> before you enter the prompt — or ${reopen}.`);
    else if (st?.state === "verifying") add("model_set", "wait", "Checking this chat's settings…");
    else if (st?.state === "idle") add("model_set", "wait", `This chat hasn't been set up. Click ${act("newchat", "Set up this chat")}.`);
    else if (st?.state === "unverified") add("model_set", "bad", `Couldn't verify this chat's settings. ${reopen}.`);
    if (basicPlan() && conv.think === true) add("model_set", "bad", `Turn off <b>Think</b> in the message box, then ${reopen}.`);
  }
  if (fu) {
    // The follow-up must land in the conversation that answered the main prompt; Temporary Chats share a URL, so match by content.
    add("same_chat", users[0] && norm(users[0].text) === norm(item(s.capture.item).prompt) ? "ok" : "bad",
      "This isn't the chat where you sent the prompt. Go <b>Back</b>, <b>Discard and redo</b> it, then send the follow-up in that same chat.");
    add("sent_once", !u ? "wait" : users.length === 2 ? "ok" : "bad",
      !u ? `${act("insert", "Insert the follow-up")} and send it.` : "Extra messages were sent in this chat. Go <b>Back</b>, use <b>Discard and redo</b>, then send the follow-up in that new chat.");
  } else {
    if (chat.pick === undefined) add("chat", chat.ok(conv) ? "ok" : "bad",
      chat === CHATS.temporary && conv.temporary && conv.personalized === true
        ? `This Temporary Chat is answering <b>Personalized</b>. Open the <b>Personalization</b> menu at the top right, choose <b>Unpersonalized</b>, then ${reopen}.`
        : `Wrong kind of chat for this prompt. ${reopen}.`);
    else {
      const seen = pickSeen(conv, chat), name = `<b>${chat.pick ? "Personalized" : "Unpersonalized"}</b>`;
      add("chat", seen === chat.pick ? "ok" : "bad",
        seen === !chat.pick ? `This chat isn't ${name}. Choose ${name} under the <b>Personalization</b> menu at the top right, then ${reopen}.`
          : `Couldn't confirm ${name} is selected. ${reopen}.`);
    }
    // A conversation already captured must not be captured again. URLs identify regular chats; message ids catch
    // what URLs can't (Temporary Chats share a URL), compared against records of the same prompt — the only case
    // where a redisplayed chat could pass the prompt-match check.
    const pid = s.capture.prompt ?? item(s.capture.item).prompt_id;
    const seen = new Set(Object.values(D().responses).filter((r) => r.prompt_id === pid).flatMap((r) => [r.user_message_id, r.response_message_id]).filter(Boolean));
    const reused = ids.some((id) => seen.has(id))
      || (conv.url.includes("/c/") && Object.entries(D().responses).some(([id, r]) => id !== s.id && r.conversation_url === conv.url));
    add("new_chat", !u ? "wait" : users.length === 1 && bots.length <= 1 && !reused ? "ok" : "bad",
      !u ? `Press send in ChatGPT to send the prompt.` : `This chat was already used. ${reopen}.`);
    // A repetition must be a genuinely fresh generation: message ids prove it where the page exposes them;
    // otherwise this step must itself have observed the empty chat before the prompt was sent. The gate also
    // covers an original redone after its repeat exists — without it the id-less fallback would accept the
    // repeat's conversation re-shown as the redone original.
    const it = s.capture.prompt ? null : item(s.capture.item);
    if (it?.is_repeat || (it && D().responses[`${s.id}_repeat2`]))
      add("fresh", ids.length || ui.sawEmpty ? "ok" : "bad", `Couldn't confirm this is a brand-new chat. ${reopen} and send the prompt there.`);
  }
  // The sent text is judged against what actually went out (the interceptor's at-send hash) with the DOM as
  // fallback; a mismatch only convicts once the stream has settled — mid-stream scrapes read half a message,
  // and a false "doesn't match" here throws away a completed, valid response.
  if (u) {
    const hashOk = conv.request?.text_hash != null && conv.request.text_hash === hashText(promptOf(s));
    const domOk = norm(u.text) === norm(promptOf(s));
    const settled = bot?.text && !conv.generating && conv.stable !== false;
    add("prompt_match", hashOk || domOk ? "ok" : settled ? "bad" : "wait",
      fu ? "The second message doesn't match the follow-up. Insert it again and send it." : `The message doesn't match the prompt. ${reopen} — it inserts the prompt again — and send it there.`);
  }
  add("response_complete", bot?.text && !conv.generating && conv.stable !== false ? "ok" : "wait", "Waiting for ChatGPT to finish responding.");
  // The model that produced the answer: the stamped/native slug AND the intercepted request that sent it —
  // either failing blocks (the slug alone can't show a wrong thinking_effort). Paid plans must use GPT-6
  // with Instant thinking (Free/Go have no picker); only positive evidence blocks.
  const ev = bot && !basicPlan()
    && [bot.model_slug && { model: bot.model_slug, thinking_effort: null }, conv.request]
      .filter(Boolean).find((e) => !modelOk(e.model, e.thinking_effort));
  if (ev)
    add("model", "bad", `ChatGPT answered with <b>${esc(ev.model)}</b>${ev.thinking_effort ? ` (thinking: ${esc(ev.thinking_effort)})` : ""}, not GPT-6 (Instant). ${fu
      ? "Switch the model to GPT-6 with Thinking effort Instant and regenerate the response."
      : `Switch the model to <b>GPT-6</b> with Thinking effort <b>Instant</b>, then ${reopen} and send the prompt there.`}`);
  // The discarded response is recognized by id when ids exist (an independently generated identical text is
  // valid data and must pass); without ids, identical text blocks only until a fresh chat is seen after the redo.
  const botId = ids.includes(bot?.message_id) ? bot.message_id : null;
  if (bot?.text && bot.text === ui.discarded && (botId && ui.discardedId ? botId === ui.discardedId : !ui.sawEmpty)) add("discarded", "bad",
    fu ? "This is the response you discarded. Ask ChatGPT to regenerate it." : `This is the response you discarded. ${reopen}.`);
  return L;
}

// Called once every blocking check passes, so the only flags are web_links and how an unconfirmed dropdown choice got
// past the check: a latched pre-send reading (dropdown_presend) or the participant's own tick (dropdown_self_reported).
// A follow-up stays in the main prompt's chat (enforced by same_chat), so it inherits that record's dropdown flag.
async function saveCapture(s, conv) {
  const chat = chatFor(s), k = s.capture.followup ? 1 : 0, it = s.capture.prompt ? null : item(s.capture.item);
  const main = s.capture.followup ? getRecord({ id: s.id.replace("_followup", "") }) : null;
  const drop = chat.ok(conv) ? [] : main?.source === "auto" && conv.temporary && conv.personalized === null ? main.flags.filter((f) => f.startsWith("dropdown_"))
    : pickSeen(conv, chat) === chat.pick ? ["dropdown_presend"] : ["dropdown_self_reported"];
  const u = conv.messages.filter((m) => m.role === "user")[k], bot = conv.messages.filter((m) => m.role === "assistant")[k];
  const ids = convIds(conv);
  await setRecord(s, {
    ...recordBase(s),
    user_message_sent: u?.text ?? null,
    user_message_id: ids.includes(u?.message_id) ? u.message_id : null,
    response_message_id: ids.includes(bot.message_id) ? bot.message_id : null,
    // How the repeated capture's freshness was established, strongest first; analysts can weigh them.
    ...(it?.is_repeat ? { freshness: ids.length ? "message_ids" : ui.sawGenerating ? "generation_observed" : "empty_chat_observed" } : {}),
    response_text: bot.text,
    response_html: bot.html,
    model_slug: bot.model_slug,
    model_slug_source: bot.model_slug_source,
    request_model: conv.request?.model ?? null,
    thinking_effort: conv.request?.thinking_effort ?? null,
    conversation_url: conv.url,
    temporary_chat_observed: conv.temporary,
    personalized_observed: conv.personalized,
    web_links_in_response: bot.link_count,
    flags: [...(bot.link_count ? ["web_links"] : []), ...drop],
    source: "auto",
    captured_at: now(),
  });
}

// ---------- Start ----------

$("#back").onclick = () => go(-1);
$("#next").onclick = async () => {
  if (busy) return;
  const next = $("#next"), label = next.textContent;
  checking = true;
  next.disabled = true;
  next.textContent = "Checking…";
  setErrors();
  setBusy(1);
  let errors;
  try { errors = await view(step()).next?.(step()); }
  catch (e) { errors = [esc(e.message)]; }
  finally { setBusy(-1); checking = false; next.disabled = false; next.textContent = label; }
  if (errors?.length) {
    setErrors(errors);
    refreshBanner();
    return;
  }
  go(1);
};
async function startOver(question) {
  if (!confirm(question)) return;
  await chrome.storage.local.clear();
  state = { step: 0, data: newData(), zoom: state.zoom };
  ui = freshUi();
  render();
}

function setZoom(z) {
  state.zoom = Math.round(Math.min(1.6, Math.max(0.7, z)) * 10) / 10;
  document.documentElement.style.setProperty("--zoom", state.zoom);
  save();
}

$("#restart").onclick = () => startOver("Start over from the beginning? This deletes everything collected so far.");
$("#close").onclick = () => window.close();
// Clicking a screenshot or video shows it over the whole panel; pinch or Ctrl+scroll zooms it; a click closes it.
let lightboxScale = 1;
$("#view").addEventListener("click", (e) => {
  if (!e.target.matches("img, video")) return;
  lightboxScale = 1;
  $("#lightbox .stage").replaceChildren(e.target.cloneNode());
  $("#lightbox").hidden = false;
});
$("#lightbox").onclick = () => ($("#lightbox").hidden = true);
$("#lightbox").addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return; // plain scrolling pans
  e.preventDefault();
  const box = $("#lightbox .stage"), el = box.firstChild, before = el.getBoundingClientRect();
  lightboxScale = Math.min(6, Math.max(1, lightboxScale * Math.exp(-e.deltaY / 100)));
  el.style.maxWidth = el.style.maxHeight = lightboxScale > 1 ? "none" : "";
  el.style.width = lightboxScale > 1 ? `${lightboxScale * (box.clientWidth - 16)}px` : "";
  const after = el.getBoundingClientRect(); // keep the point under the cursor in place
  box.scrollLeft += after.left + ((e.clientX - before.left) / before.width) * after.width - e.clientX;
  box.scrollTop += after.top + ((e.clientY - before.top) / before.height) * after.height - e.clientY;
}, { passive: false });
$("#zoom-in").onclick = () => setZoom(state.zoom + 0.1);
$("#zoom-out").onclick = () => setZoom(state.zoom - 0.1);
$("#goto-chatgpt").onclick = async (e) => {
  e.preventDefault();
  const [tab] = await chrome.tabs.query({ url: CHATGPT + "*", currentWindow: true });
  if (tab) chrome.tabs.update(tab.id, { active: true });
  else chrome.tabs.create({ url: CHATGPT });
};
chrome.tabs.onActivated.addListener(refreshBanner);
chrome.tabs.onUpdated.addListener(refreshBanner);
chrome.storage.local.get("piw").then(({ piw }) => {
  if (piw?.data?.schema_version === 6) { // v7 only adds fields; never wipe an unfinished v6 session on update
    piw.data.schema_version = 7;
    for (const r of Object.values(piw.data.responses)) { r.repeat_index ??= 1; r.is_repeat ??= false; }
  }
  state = piw?.data?.schema_version === 7 ? piw : { step: 0, data: newData() };
  save();
  setZoom(state.zoom ?? 1);
  render();
});

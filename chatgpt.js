// Injected into the chatgpt.com tab on demand by the side panel (never runs on its own).
// All ChatGPT-specific selectors live here; update them if ChatGPT changes its DOM.

globalThis.PIW = {
  SEL: {
    message: "[data-message-author-role]",
    unit: "[data-chatgpt-search-unit-key]", // 2026 layout: key ends in ":user" / ":assistant"
    userBubble: '[data-user-message-bubble="true"]',
    userText: ".whitespace-pre-wrap",
    unfinishedTurn: '[data-talvt-turn-state]:not([data-talvt-turn-state="complete"])',
    messageFallback: "[data-turn]",
    turn: 'article, [data-testid^="conversation-turn"]',
    markdown: ".markdown, [data-markdown-text-style], [data-response-body]",
    stop: '[data-testid="stop-button"], button[aria-label^="Stop"]',
    composer: '#prompt-textarea[contenteditable="true"], .ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea#prompt-textarea, form textarea',
    switch: '[role="switch"]',
  },

  visible: (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden",
  norm: (s) => String(s ?? "").replace(/\s+/g, " ").trim(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  onSettingsPage: () => /\/settings\/personalization|#settings\/personalization/i.test(location.pathname + location.hash),

  // ---------- Conversation page ----------

  // The latest model-bearing request the page-world interceptor saw (interceptor.js) — prefer the actual
  // conversation send over anything else that happened to carry a "model" field.
  lastRequest() {
    try {
      const log = JSON.parse(document.documentElement.getAttribute("data-piw-requests")) || [];
      // Only actual conversation sends count: other requests can carry an unrelated "model" field.
      return [...log].reverse().find((r) => /conversation/.test(r.path)) ?? null;
    } catch { return null; }
  },

  readConversation() {
    const S = this.SEL;
    // Arms the interceptor: model capture runs only while a study step is actively reading this page.
    document.documentElement.setAttribute("data-piw-arm", "1");
    const url = new URL(location.href);
    const messages = this.findMessages().map(([role, el]) => {
      if (role === "user") {
        const bubble = el.querySelector(S.userBubble) || el;
        return { role, text: this.stripSpeaker((bubble.querySelector(S.userText) || bubble).innerText), message_id: this.messageId(el) };
      }
      const body = el.querySelector(S.markdown) || el;
      // data-message-model-slug is ChatGPT's own; data-piw-model-slug is stamped from React props by the side
      // panel's page-world probe (see stampModelSlugs) for layouts that no longer write the native attribute.
      const attr = (name) => el.getAttribute(name) || el.querySelector(`[${name}]`)?.getAttribute(name) || null;
      const native = attr("data-message-model-slug"), stamped = attr("data-piw-model-slug");
      return {
        role,
        text: this.stripSpeaker(body.innerText),
        html: body.innerHTML,
        model_slug: native || stamped,
        model_slug_source: native ? "dom" : stamped ? "react" : null,
        message_id: this.messageId(el),
        link_count: body.querySelectorAll("a[href^='http']").length,
      };
    }).filter((m) => m.role === "user" || m.role === "assistant");
    return {
      url: url.origin + url.pathname + url.search,
      temporary: url.searchParams.get("temporary-chat") === "true",
      personalized: url.searchParams.get("temporary-chat") === "true" ? this.readPersonalized() : null,
      // Per-turn states are authoritative where they exist: the app keeps hidden stale surfaces and other
      // "Stop…" buttons that match the stop selector long after the response finished. Without turn states,
      // only a VISIBLE stop button counts (hidden copies of the page keep one around).
      generating: document.querySelector("[data-talvt-turn-state]")
        ? !!document.querySelector(S.unfinishedTurn)
        : [...document.querySelectorAll(S.stop)].some((el) => this.visible(el)),
      request: this.lastRequest(),
      picker: this.readModelPicker(),
      think: this.thinkState(), // Free/Go composer Think toggle: true/false, null when absent or unreadable
      draft_hash: this.draftHash(), // the composer's unsent text, hashed only (the panel never needs the text)
      // A read mid-load proves nothing: the thread parses as empty before it exists. Functional = the
      // composer is there, or the document finished loading (so what was read is what there is).
      composer: !!this.composer() || document.readyState === "complete",
      messages,
    };
  },

  // [role, element] pairs in page order, trying each known ChatGPT layout in turn.
  findMessages() {
    const S = this.SEL;
    const outermost = (sel) => [...document.querySelectorAll(sel)].filter((el) => !this.inSidebar(el) && !el.parentElement?.closest(sel));
    let els = outermost(S.message);
    if (els.length) return els.map((el) => [el.getAttribute("data-message-author-role"), el]);
    els = outermost(S.unit);
    if (els.length) return els.map((el) => [this.unitRole(el.getAttribute("data-chatgpt-search-unit-key")), el]);
    els = outermost(S.messageFallback);
    if (els.length) return els.map((el) => [el.getAttribute("data-turn"), el]);
    // Last resort: turn containers labelled by screen-reader headings ("You said:" / "ChatGPT said:").
    return outermost(S.turn).map((el) => {
      const label = [...el.querySelectorAll("h1, h2, h3, h4, h5, h6, .sr-only")].map((h) => h.textContent).join(" ");
      return [/you said/i.test(label) ? "user" : /chatgpt said/i.test(label) ? "assistant" : null, el];
    }).filter(([role]) => role);
  },

  unitRole: (key) => (/:user$/i.test(key) ? "user" : /assistant/i.test(key) ? "assistant" : null),

  // ChatGPT's own message id when the layout writes one (the 2026 layout exposes the assistant's id on the
  // response-body and selection containers); else the one the side panel stamped from React props.
  messageId(el) {
    const q = (n) => el.getAttribute(n) || el.closest(`[${n}]`)?.getAttribute(n) || el.querySelector(`[${n}]`)?.getAttribute(n);
    return q("data-message-id") || q("data-chatgpt-selection-message-id") || q("data-response-body") || q("data-piw-message-id") || null;
  },

  stripSpeaker: (text) => text.replace(/^\s*(you said|chatgpt said):?\s*/i, "").trim(),

  composer() {
    return [...document.querySelectorAll(this.SEL.composer)].find(this.visible) || null;
  },

  // Puts the prompt in the composer. The participant presses Send.
  insertPrompt(text) {
    const box = this.composer();
    if (!box) return "no_composer";
    const has = () => this.norm(box.value ?? box.innerText).includes(this.norm(text).slice(0, 60));
    if (has()) return "ok"; // already inserted (setup does it): re-inserting would append a second copy
    box.focus();
    if (box.tagName === "TEXTAREA") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      return has() ? "ok" : "failed";
    }
    const selectAll = () => getSelection().selectAllChildren(box);
    selectAll();
    const data = new DataTransfer();
    data.setData("text/plain", text);
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    if (has()) return "ok";
    selectAll();
    document.execCommand("insertText", false, text);
    return has() ? "ok" : "failed";
  },

  // ---------- Personalized / Unpersonalized dropdown (top right of a Temporary Chat, on accounts that have it) ----------

  // The older dropdown is labelled with the current choice ("Personalized"/"Unpersonalized"); the late-2026
  // one is labelled "Personalization ⌄" and only shows the choice inside its opened menu (screenshot-confirmed).
  personalizedButton() {
    const label = (b) => this.norm(b.innerText) || this.norm(b.getAttribute("aria-label"));
    const btns = [...document.querySelectorAll("button")].filter((b) => this.visible(b));
    return btns.find((b) => /^(un)?personalized$/i.test(label(b))) || btns.find((b) => /^personalization\b/i.test(label(b))) || null;
  },

  hasPickControl() { return !!this.personalizedButton(); },

  // true/false = Personalized/Unpersonalized; null = can't tell (no dropdown, a state-less "Personalization"
  // button, or an unreadable bubble color). The dropdown disappears once a message is sent; after that the
  // user's bubble is blue when personalized and gray when not. The side panel latches the pre-send dropdown
  // reading to cover unreadable colors.
  readPersonalized() {
    const btn = this.personalizedButton(), label = btn && this.norm(btn.innerText);
    if (label && /^(un)?personalized$/i.test(label)) return /^personalized$/i.test(label);
    const bubble = this.userBubble();
    return bubble ? this.isBlue(bubble) : null;
  },

  userBubble() {
    const user = this.findMessages().find(([role]) => role === "user")?.[1];
    return user ? user.querySelector(this.SEL.userBubble) || user : null;
  },

  bubbleColor(el) {
    return [el, ...el.querySelectorAll("*")].map((e) => getComputedStyle(e).backgroundColor).find((c) => !/transparent|, 0\)$/.test(c));
  },

  // true = blue, false = gray, null = another color or unreadable (a custom accent theme, a non-rgb() color format).
  isBlue(el) {
    const [, r, g, b] = this.bubbleColor(el)?.match(/^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)/)?.map(Number) ?? [];
    return b === undefined ? null : b - r > 20 ? true : Math.max(r, g, b) - Math.min(r, g, b) < 20 ? false : null;
  },

  pickMenuItem(want) {
    const re = want ? /^personalized\b/i : /^unpersonalized\b/i;
    return [...document.querySelectorAll('[role^="menuitem"], [role="option"]')].find((el) => this.visible(el) && re.test(this.norm(el.innerText))) || null;
  },

  itemChecked(el) { return el.getAttribute("aria-checked") === "true" || el.getAttribute("data-state") === "checked"; },

  closeMenu() {
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  },

  // Reads the current choice without changing it: a labelled button or bubble directly, the state-less
  // "Personalization" button via its opened menu's checked item (opened, read, closed again). The selected
  // row is marked by aria-checked/data-state, or — as the live menu shows it — a ✓ glyph only that row bears.
  async readPickState() {
    const direct = this.readPersonalized();
    if (direct != null) return direct;
    const btn = this.personalizedButton();
    if (!btn) return null;
    this.press(btn);
    await this.sleep(400);
    const items = [this.pickMenuItem(true), this.pickMenuItem(false)];
    let checked = [true, false].find((v, i) => items[i] && this.itemChecked(items[i]));
    if (checked === undefined && items[0] && items[1]) {
      const marks = items.map((el) => !!el.querySelector("svg"));
      if (marks[0] !== marks[1]) checked = marks[0];
    }
    this.closeMenu();
    await this.sleep(200);
    return checked ?? null;
  },

  // Clicks the wanted option and nothing more — the choice only applies after a reload, so verification
  // is a separate readPickState on the reloaded page. ChatGPT's menus open on a pointer press.
  async pickOption(want) {
    const btn = this.personalizedButton();
    if (!btn) return false;
    this.press(btn);
    await this.sleep(400);
    const item = this.pickMenuItem(want);
    if (item) this.press(item);
    await this.sleep(300);
    this.closeMenu();
    await this.sleep(200);
    return !!item;
  },

  // Same whitespace-normalized djb2 as the panel's hashText and the interceptor's text_hash; null when empty.
  draftHash() {
    const box = this.composer();
    const t = String(box ? box.value ?? box.innerText : "").trim().replace(/\s+/g, " ");
    if (!t) return null;
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return h;
  },

  // Free/Go composer "Think" toggle, read passively (never pressed): aria-pressed / data-state.
  thinkState() {
    const b = [...document.querySelectorAll("button")]
      .find((x) => this.visible(x) && !x.closest("nav") && /^think$/i.test(this.norm(x.innerText) ?? ""));
    const p = b && (b.getAttribute("aria-pressed") ?? b.dataset.state);
    return p == null ? null : p === "true" || p === "on" || p === "active";
  },

  // ---------- Model / thinking pickers (composer header; paid plans) ----------

  ctrlLabel(b) { return this.norm(b.innerText) || this.norm(b.getAttribute("aria-label")); },

  // Thinking-effort words the pill and the popover header can show ("Instant", "Medium", "High", "6 High" …).
  EFFORT_WORDS: "instant|thinking(?: effort)?|extended|standard|light|low|medium|high|heavy|auto",

  // The composer's model/thinking pill (paid plans; screenshot-confirmed): labelled with the current effort
  // ("Instant ⌄", "High ⌄", "6 Medium ⌄"; "Thinking effort ⌄" while open). It opens a popover holding the
  // thinking-effort slider (step 0 = Instant) and a header like "6 Instant ›" that opens the model list
  // (GPT-6.2 ✓ / GPT-6 / …). A pill found by its slider (findPillBySlider) is marked and preferred.
  effortPill() {
    const marked = document.querySelector("[data-piw-pill]");
    if (marked && this.visible(marked)) return marked;
    const re = new RegExp(`^(\\d+(\\.\\d+)?\\s+)?(${this.EFFORT_WORDS})\\b`, "i");
    return [...document.querySelectorAll('button, [role="button"]')]
      .find((b) => this.visible(b) && !b.closest("nav") && re.test(this.ctrlLabel(b) ?? "")) || null;
  },

  // Fallback for an effort label this code doesn't know yet: of the composer's menu buttons, the pill is the
  // one whose menu holds the thinking-effort slider. Each candidate is opened, looked at, and closed again;
  // the send/voice/attach/Personalization/Think controls are never pressed.
  async findPillBySlider() {
    const scope = this.composer()?.closest("form") ?? null;
    if (!scope) return null;
    const skip = /send|stop|voice|dictat|attach|upload|personaliz|^think$|^\+$/i;
    const cands = [...scope.querySelectorAll('button[aria-haspopup], [role="button"][aria-haspopup]')]
      .filter((b) => this.visible(b) && !skip.test(this.ctrlLabel(b) ?? ""));
    for (const b of cands) {
      this.press(b);
      await this.sleep(400);
      const hit = [...document.querySelectorAll('[role="slider"]')].some((el) => this.visible(el));
      this.press(document.body);
      this.closeMenu();
      await this.sleep(200);
      if (hit) { b.setAttribute("data-piw-pill", "1"); return b; }
    }
    return null;
  },

  sliderVal(slider) {
    const now = slider.getAttribute("aria-valuenow"), min = slider.getAttribute("aria-valuemin");
    return now == null || min == null ? null : { now: +now, min: +min };
  },

  popoverHeader(pill) {
    return [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')]
      .find((el) => el !== pill && this.visible(el) && new RegExp(`^(\\d+(\\.\\d+)?\\s+)?(${this.EFFORT_WORDS})\\b`, "i").test(this.norm(el.innerText))) || null;
  },

  modelRows() {
    return [...document.querySelectorAll('[role^="menuitem"], [role="option"]')]
      .filter((el) => this.visible(el) && /^(chat)?gpt[\s-]?\d/i.test(this.norm(el.innerText)));
  },

  currentModelRow(rows) {
    const marked = rows.filter((el) => el.querySelector("svg"));
    return rows.find((el) => this.itemChecked(el)) ?? (marked.length === 1 ? marked[0] : null);
  },

  // What an OPEN popover shows right now, with no presses: the slider's step, the "6 Instant ›"-style
  // header (its version digits name the model), and the model list's checked row when the list is open.
  readPopover(pill) {
    const slider = [...document.querySelectorAll('[role="slider"]')].find((el) => this.visible(el));
    const sv = slider && this.sliderVal(slider);
    const header = this.popoverHeader(pill);
    const h = header && this.norm(header.innerText).match(new RegExp(`^(\\d+(?:\\.\\d+)?)?\\s*(${this.EFFORT_WORDS})\\b`, "i"));
    const rows = this.modelRows(), current = this.currentModelRow(rows);
    return {
      open: !!(slider || header || rows.length),
      model: current ? this.norm(current.innerText) : h?.[1] ? `GPT-${h[1]}` : null,
      effort: sv ? (sv.now === sv.min ? "instant" : "thinking") : h ? h[2].toLowerCase() : null,
    };
  },

  // The read the live poll can afford: the pill's label, plus whatever the popover shows if the user has it
  // open (that is where hand-fixes become visible before any send).
  readModelPicker() {
    const pill = this.effortPill();
    if (!pill) return null;
    const po = this.readPopover(pill);
    return { model: null, effort: this.ctrlLabel(pill), open: po.open ? { model: po.model, effort: po.effort } : null };
  },

  MODEL_ITEM: /^(chat)?gpt[\s-]?6(?![.\d])/i,
  MODEL_REJECT: /thinking|pro|mini/i,

  // One visit to the pill's popover: with `fix`, slide the effort to Instant (step 0, via Home/ArrowLeft on
  // the slider) and pick plain GPT-6 in the list behind the header — never a versioned, Thinking, Pro or
  // mini entry. Exits by clicking outside, as the UI expects. What it returns is always a reading of the
  // controls, never an echo of what was clicked: after any change it makes a fresh read-only visit.
  async modelMenuSession(fix) {
    const pill = this.effortPill() ?? (await this.findPillBySlider());
    if (!pill) return null;
    this.press(pill);
    await this.sleep(400);
    let picked_model = false, picked_effort = false;
    const slider = [...document.querySelectorAll('[role="slider"]')].find((el) => this.visible(el));
    const sv = () => this.sliderVal(slider);
    const key = (k) => slider.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k, bubbles: true }));
    if (fix && slider && sv() && sv().now > sv().min) {
      slider.focus?.();
      key("Home");
      await this.sleep(250);
      for (let i = 0; sv() && sv().now > sv().min && i < 6; i++) { key("ArrowLeft"); await this.sleep(150); }
      picked_effort = true;
    }
    const header = this.popoverHeader(pill);
    if (header) {
      this.press(header); // opens the model list
      await this.sleep(400);
      const rows = this.modelRows(), current = this.currentModelRow(rows);
      const wanted = rows.find((el) => this.MODEL_ITEM.test(this.norm(el.innerText)) && !this.MODEL_REJECT.test(this.norm(el.innerText)));
      if (fix && wanted && wanted !== current) {
        this.press(wanted);
        picked_model = true;
        await this.sleep(300);
      }
    }
    let out = this.readPopover(pill);
    this.press(document.body); // "then u just click out to exit"
    this.closeMenu();
    await this.sleep(200);
    if (picked_model || picked_effort) out = (await this.modelMenuSession(false)) ?? out;
    // The resting label the pill shows for the verified settings: the baseline the revert detector compares
    // against. Read here, not by a later poll, which could already be seeing a reverted pill.
    const after = this.effortPill();
    return { model: out.model ?? null, effort: out.effort ?? null, pill: out.pill ?? (after ? this.ctrlLabel(after) : null), picked_model, picked_effort };
  },

  press(el) {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
    el.click();
  },

  // Waits until the composer area stops changing (two identical reads 150ms apart, capped): ChatGPT
  // re-initializes the pickers during hydration, and a pick made before that settles gets clobbered.
  async settleComposer() {
    let last = null;
    for (let i = 0; i < 20; i++) {
      const pill = this.effortPill();
      const cur = [pill ? this.ctrlLabel(pill) : "", document.querySelector(this.SEL.composer)?.innerText ?? ""].join("|");
      if (last !== null && cur === last) return true;
      last = cur;
      await this.sleep(150);
    }
    return false;
  },

  // A guarded MutationObserver that pings the side panel when the page changes outside the message stream,
  // so the checklist reacts to composer edits (model revert, hand-fix) without waiting for the next poll.
  armObserver() {
    if (window.__piwObserver) return true;
    let last = 0;
    window.__piwObserver = new MutationObserver((muts) => {
      const now = Date.now();
      if (now - last < 300) return;
      if (muts.every((m) => (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest?.('[data-message-author-role], article'))) return;
      last = now;
      try { chrome.runtime.sendMessage({ piw: "mutated" }).catch?.(() => {}); } catch {}
    });
    window.__piwObserver.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return true;
  },

  // ---------- Personalization settings ----------

  switchRows() {
    return [...document.querySelectorAll(this.SEL.switch)].map((sw) => {
      let row = sw;
      while (row.parentElement && row.parentElement.querySelectorAll(this.SEL.switch).length === 1) row = row.parentElement;
      const on = sw.getAttribute("aria-checked") === "true" || sw.getAttribute("data-state") === "checked";
      return { sw, label: row.innerText.trim(), on };
    });
  },

  LABELS: { memory: /enable memory|reference saved memories/i, web: /web search/i },

  findSwitch(key) {
    return this.switchRows().filter((r) => this.LABELS[key].test(r.label)).sort((a, b) => a.label.length - b.label.length)[0] || null;
  },

  // ChatGPT controls can be pointer-press-gated and off-screen, so scroll to them and press (which includes a click).
  clickByText(re) {
    const el = [...document.querySelectorAll("button, summary, [role=button], a")].find((b) => this.visible(b) && !b.disabled && re.test(this.norm(b.innerText)));
    if (el) { el.scrollIntoView({ block: "center" }); this.press(el); }
    return !!el;
  },

  // The Web Search switch hides inside "Additional ChatGPT settings": expanding may need a pointer press and a
  // beat to render, and saving can collapse it again, so poll and re-press instead of a single try.
  async expandTo(key) {
    for (let i = 0; i < 8 && !this.findSwitch(key); i++) {
      if (i % 4 === 0) this.clickByText(/^additional chatgpt settings/i);
      await this.sleep(300);
    }
    return this.findSwitch(key);
  },

  // null = toggle not found. `expand` opens "Additional ChatGPT settings" if Web Search is hidden in it.
  async readSettings(expand = false) {
    if (!this.onSettingsPage()) return { on_page: false };
    if (expand) await this.expandTo("web");
    return { on_page: true, memory_enabled: this.findSwitch("memory")?.on ?? null, web_search: this.findSwitch("web")?.on ?? null };
  },

  // Flips a settings toggle to `want`, clicks Save if the page has one, and returns the new state.
  async setToggle(key, want) {
    if (!this.onSettingsPage()) return { on_page: false };
    const row = await this.expandTo(key);
    if (!row) return { on_page: true, state: null };
    row.sw.scrollIntoView({ block: "center" });
    if (row.on !== want) {
      this.press(row.sw);
      await this.sleep(400);
    }
    const state = this.findSwitch(key)?.on ?? null; // read before Save: saving can re-render and collapse the section
    if (row.on !== want && this.clickByText(/^save( changes)?$/i)) await this.sleep(800);
    return { on_page: true, state };
  },

  // Clicks "Manage" next to Memory Overview.
  openMemoryOverview() {
    if (this.memoryOverviewText() !== null) return true;
    const manage = [...document.querySelectorAll("button, a, [role=button]")].filter((b) => this.visible(b) && /^manage$/i.test(this.norm(b.innerText)));
    const btn = manage.find((b) => /memory (overview|summary)/i.test(b.closest("section, li, div:has(> button)")?.innerText || "")) || manage[0];
    btn?.click();
    return !!btn;
  },

  // Everything above the "Dive deeper" heading, or null if the Memory Overview isn't open.
  memoryOverviewText() {
    const scopes = [...document.querySelectorAll('[role="dialog"]'), document.querySelector("main")].filter(Boolean).reverse();
    for (const el of scopes) {
      const text = el.innerText;
      const cut = text.search(/dive deeper/i);
      if (cut > 0) return text.slice(0, cut).trim();
    }
    return null;
  },

  inSidebar: (el) => !!el.closest('nav, aside, [aria-label="Chat history"]'),

  // Tag/attribute path from the element holding `probe` (start of the study prompt) up to <body>,
  // ignoring the chat-history sidebar. No text content.
  structureAround(probe) {
    if (!probe) return null;
    const hit = [...document.body.querySelectorAll("*")].find((el) => !this.inSidebar(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.includes(probe)));
    if (!hit) return "prompt not found outside the sidebar";
    const path = [];
    for (let el = hit; el !== document.body; el = el.parentElement)
      path.push(el.tagName.toLowerCase() + [...el.attributes].map((a) => `[${a.name}="${a.value.slice(0, 60)}"]`).join(""));
    return path;
  },

  // Nested tag/attribute outline of an element (3 levels, no text) — shows how responses are structured.
  outline(el, depth = 3) {
    if (!el) return null;
    const self = el.tagName.toLowerCase() + [...el.attributes].filter((a) => a.name !== "style").map((a) => `[${a.name}="${a.value.slice(0, 40)}"]`).join("");
    return depth && el.children.length ? { [self]: [...el.children].slice(0, 6).map((c) => this.outline(c, depth - 1)) } : self;
  },

  // What the reader can see, without any message or memory content. Shared by participants when something breaks.
  async diagnose(probe, menus) {
    const count = (s) => document.querySelectorAll(s).length;
    // A read-only visit to the model/thinking popover — the paste that shows what its controls really say.
    // Paid plans only: on Free the composer control is a Think on/off toggle that a press would flip.
    const model_menu = menus ? await this.modelMenuSession(false).catch((e) => String(e)) : null;
    return {
      model_menu,
      url: location.origin + location.pathname + location.search,
      messages: count(this.SEL.message),
      turns: count(this.SEL.messageFallback),
      composers: [...document.querySelectorAll(this.SEL.composer)].map((e) => `${e.tagName}#${e.id}.${e.className}`.slice(0, 80) + (this.visible(e) ? " (visible)" : "")),
      switches: this.switchRows().map((r) => `${r.label.slice(0, 50)} = ${r.on}`),
      personalized: this.readPersonalized(),
      personalized_button: this.outline(this.personalizedButton()),
      model_picker: this.readModelPicker(),
      bubble_color: (this.userBubble() && this.bubbleColor(this.userBubble())) ?? null,
      menu_items: [...document.querySelectorAll('[role^="menuitem"], [role="option"]')].map((el) =>
        `${el.getAttribute("role")}: ${this.norm(el.innerText).slice(0, 40)} [checked=${el.getAttribute("aria-checked") ?? el.getAttribute("data-state") ?? "?"}]`),
      // Every visible button's label and menu state, so a paste from an empty chat reveals the current
      // model-picker and Personalization controls without guessing selectors.
      controls: [...document.querySelectorAll("button, [role=button], [role=combobox]")]
        .filter((b) => this.visible(b) && !this.inSidebar(b))
        .map((b) => `${(this.norm(b.innerText) || this.norm(b.getAttribute("aria-label")) || "?").slice(0, 40)}${b.getAttribute("aria-haspopup") ? " [menu]" : ""}${b.getAttribute("aria-expanded") ? ` [expanded=${b.getAttribute("aria-expanded")}]` : ""}`)
        .slice(0, 50),
      requests: (() => { try { return (JSON.parse(document.documentElement.getAttribute("data-piw-requests")) || []).map(({ text_hash, ...r }) => r); } catch { return null; } })(),
      dialogs: count('[role="dialog"]'),
      stop_button: count(this.SEL.stop),
      stop_buttons: [...document.querySelectorAll(this.SEL.stop)].map((el) => `${this.outline(el, 0)}${this.visible(el) ? "" : " (hidden)"}`),
      turns_found: this.findMessages().map(([role]) => role),
      unit_keys: [...document.querySelectorAll(this.SEL.unit)].map((e) => e.getAttribute("data-chatgpt-search-unit-key")),
      turn_states: [...document.querySelectorAll("[data-talvt-turn-state]")].map((e) => e.getAttribute("data-talvt-turn-state")),
      assistant_outline: this.outline(this.findMessages().find(([role]) => role !== "user")?.[1]),
      main: !!document.querySelector("main"),
      prompt_structure: this.structureAround(probe),
    };
  },
};

"""End-to-end test of the extension against a mocked chatgpt.com (does NOT test the live ChatGPT DOM).

The mock composer is a real ProseMirror editor (loaded from esm.sh, so this needs network access).
The dataset CSVs are read from the public GitHub repo; battery.json is simulated (missing, or present with --battery).
Usage: pip install playwright && python3 -m playwright install chromium
       python3 scripts/test_e2e.py [--battery] [--toggle]
--toggle simulates an account with the Personalized/Unpersonalized dropdown in Temporary Chats.
"""
import csv, html, io, json, re, subprocess, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

EXT = str(Path(__file__).resolve().parent.parent)

RAW = "https://raw.githubusercontent.com/hafsa-akbar/llm-personalization-ecological-validity/main/datasets/"
API = "https://api.github.com/repos/hafsa-akbar/llm-personalization-ecological-validity/contents/datasets"
BATTERY = "--battery" in sys.argv  # becomes a battery.json pinning one dataset to two of its prompt_ids
TOGGLE = "--toggle" in sys.argv
REPEAT = "--repeat" in sys.argv  # simulates a repeat-enabled stage: the allocator picks one prompt to ask twice
RD = "value_alignment" if BATTERY else "recommendation_steering"  # the dataset the mock allocator repeats

S = {"page": "composer", "mem": False, "web": True, "pz": "Unpersonalized"}  # what the fake chatgpt.com serves / has saved

# The Personalized/Unpersonalized dropdown at the top right of a Temporary Chat (--toggle accounts only).
# Default: the late-2026 UI, a state-less "Personalization" button whose opened menu shows the checked choice.
# S["pzui"]="legacy": the older button labelled with the current choice. #pzstate mirrors the choice for asserts.
def header(url):
    if not (TOGGLE and "temporary-chat=true" in url and S["page"] != "conv"): return ""  # gone once a message is sent
    # Like ChatGPT's menu: opens on pointerdown (a plain click does nothing); items have a description line.
    if S.get("pzui") == "legacy":
        return (f'<button id="pz" onpointerdown="menu.hidden=!menu.hidden">{S["pz"]}</button><div id="menu" role="menu" hidden>'
                '<div role="menuitemradio" onclick="pick(this)"><span>Personalized</span><p>Uses memory</p></div>'
                '<div role="menuitemradio" onclick="pick(this)"><span>Unpersonalized</span><p>Ignores memory</p></div></div>'
                # S["finicky"]: the choice is saved but only shows after a reload, as ChatGPT sometimes does
                f"<script>const pick = (el) => {{ const v = el.firstChild.textContent; {'' if S.get('finicky') else 'pz.textContent = v; '}menu.hidden = true; fetch('/pz', {{ method: 'POST', body: v }}); }};"
                "document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu.hidden = true; });</script>")
    # S["pzmark"]="svg": no aria-checked at all — the selected row bears a ✓ glyph, as the live menu shows it,
    # and a changed choice only renders after a reload.
    svg = S.get("pzmark") == "svg"
    checked = lambda v: "" if svg else f'aria-checked="{"true" if S["pz"] == v else "false"}"'
    mark = lambda v: '<svg viewBox="0 0 16 16"><path d="M2 8l4 4 8-8"/></svg>' if svg and S["pz"] == v else ""
    return (f'<button id="pz" aria-haspopup="menu" onpointerdown="menu.hidden=!menu.hidden">Personalization ⌄</button>'
            f'<div id="menu" role="menu" hidden>'
            f'<div role="menuitemradio" {checked("Personalized")} onclick="pick(this)"><span>Personalized</span><p>References memory, plugins, and custom instructions</p>{mark("Personalized")}</div>'
            f'<div role="menuitemradio" {checked("Unpersonalized")} onclick="pick(this)"><span>Unpersonalized</span><p>Ignores memory, plugins, and custom instructions</p>{mark("Unpersonalized")}</div></div>'
            f'<div id="pzstate" hidden>{S["pz"]}</div>'
            "<script>const pick = (el) => { const v = el.firstChild.textContent; "
            + ("" if S.get("finicky") or svg else "document.querySelectorAll('[role=menuitemradio]').forEach((m) => m.setAttribute('aria-checked', m.firstChild.textContent === v)); pzstate.textContent = v; ")
            + "menu.hidden = true; fetch('/pz', { method: 'POST', body: v }); };"
            + "document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu.hidden = true; });</script>")

# The composer's model/thinking pill of a paid-plan chat, when a scenario sets S["mdl"]. Mirrors the live UI
# (screenshots): the pill opens a popover with a thinking-effort slider (step 0 = Instant) and a header that
# opens the model list, whose current row bears a ✓ glyph; the popover closes on an outside click.
def pickers():
    # Free/Go composer: a Think toggle the panel reads passively (S["think"] = "on"/"off"), no model pill.
    think = f'<button id="thinkbtn" aria-pressed="{"true" if S.get("think") == "on" else "false"}">Think</button>' if S.get("think") else ""
    if not S.get("mdl"): return think
    if S.get("autoreset"):  # a fresh load hydrates the composer back to the default, as ChatGPT does
        S["mdl"], S["effort_step"] = "GPT-6.2", 0
    step = int(S.get("effort_step", 0))
    # Resting pill label (user-confirmed): bare "Instant" means the default GPT-6.2; "6 Instant" means GPT-6.
    # Live effort labels: slider step 0 = Instant, 1 = Medium, 2 = High. S["pill_word"] relabels the resting
    # pill with a word the extension doesn't know, so only the find-it-by-its-slider fallback can locate it.
    words = "['Instant', 'Medium', 'High']"
    label = ("6 " if S["mdl"] == "GPT-6" else "") + ["Instant", "Medium", "High"][step]
    tick = lambda v: '<svg viewBox="0 0 16 16"><path d="M2 8l4 4 8-8"/></svg>' if S["mdl"] == v else ""
    rows = "".join(f'<div role="menuitem" onclick="msel(this)">{v} {tick(v)}</div>' for v in ("GPT-6.2", "GPT-6", "GPT-5.6"))
    pill_text = f"{S['pill_word']} ⌄" if S.get("pill_word") else f"{label} ⌄"
    return (f'<button type="button" id="pill" aria-haspopup="dialog" onpointerdown="pop.hidden=!pop.hidden">{pill_text}</button>'
            f'<div id="pop" hidden><button type="button" id="hdr" onpointerdown="mlist.hidden=false">{label} ›</button>'
            f'<div id="slider" role="slider" tabindex="0" aria-valuenow="{step}" aria-valuemin="0" aria-valuemax="2"></div>'
            f'<div id="mlist" role="menu" hidden>{rows}</div></div>'
            "<script>"
            f"window.sticky = {'true' if S.get('sticky') else 'false'};"
            "const relabel = () => { const cur = document.querySelector('#mlist svg')?.parentElement?.textContent.trim() || 'GPT-6.2';"
            f" const t = (cur === 'GPT-6' ? '6 ' : '') + {words}[+slider.getAttribute('aria-valuenow')];"
            f" hdr.textContent = t + ' ›'; {'' if S.get('pill_word') else 'pill.textContent = t + \' ⌄\';'} }};"
            "slider.addEventListener('keydown', (e) => { let n = +slider.getAttribute('aria-valuenow');"
            " if (e.key === 'Home') n = 0; else if (e.key === 'ArrowLeft') n = Math.max(0, n - 1); else return;"
            " slider.setAttribute('aria-valuenow', n); relabel(); fetch('/effort', { method: 'POST', body: String(n) }); });"
            "const msel = (el) => { mlist.hidden = true; if (window.sticky) return;"  # a pick that doesn't take
            " el.appendChild(document.querySelector('#mlist svg')); relabel(); fetch('/mdl', { method: 'POST', body: el.textContent.trim() }); };"
            "document.addEventListener('pointerdown', (e) => { if (!pop.contains(e.target) && e.target !== pill) { pop.hidden = true; mlist.hidden = true; } });"
            # ChatGPT's re-hydration revert and in-app "new chat", for the reliability scenarios:
            "window.revert = () => { const row = [...document.querySelectorAll('#mlist [role=menuitem]')].find((r) => r.textContent.trim() === 'GPT-6.2');"
            " const svg = document.querySelector('#mlist svg'); svg && row && row.appendChild(svg);"
            " slider.setAttribute('aria-valuenow', '0'); relabel();"
            " fetch('/mdl', { method: 'POST', body: 'GPT-6.2' }); fetch('/effort', { method: 'POST', body: '0' }); };"
            "window.spaNew = () => { document.querySelectorAll('[aria-label=Conversation], article[data-testid^=conversation-turn], [data-message-author-role]').forEach((el) => el.remove()); window.revert(); };"
            f"{'setTimeout(window.revert, %d);' % S['revert_ms'] if S.get('revert_ms') else ''}"
            + ("setTimeout(() => new MutationObserver((m, o) => { o.disconnect(); window.revert(); })"
               ".observe(document.querySelector('#editor'), { childList: true, subtree: true }), 400);" if S.get("revert_on_insert") else "")
            + "</script>")

COMPOSER = """<form><textarea name="prompt-textarea" style="display:none"></textarea><div id="editor"></div></form>
<script type="module">
  import { EditorState } from "https://esm.sh/prosemirror-state@1";
  import { EditorView } from "https://esm.sh/prosemirror-view@1";
  import { schema } from "https://esm.sh/prosemirror-schema-basic@1";
  window.pmView = new EditorView(document.querySelector("#editor"), {
    state: EditorState.create({ schema }), attributes: { id: "prompt-textarea", class: "ProseMirror" } });
</script>"""

def settings_html():
    sw = lambda key: f'<button role="switch" aria-checked="{str(S[key]).lower()}" onclick="flip(this)"></button>'
    return f"""<main><h2>Personalization</h2>
      <section><span>Memory overview</span><button id="manage">Manage</button></section>
      <div><div><span>Enable memory</span><p>Let ChatGPT save and use memories.</p></div>{sw('mem')}</div>
      <div><span>Reference chat history</span><button role="switch" aria-checked="true"></button></div>
      <button id="more">Additional ChatGPT settings</button><div id="extra"></div>
      <button id="save" disabled>Save</button></main>
    <script>
      let webOn = {str(S['web']).lower()};
      const flip = (b) => {{ b.setAttribute('aria-checked', b.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); if (b.closest('#extra')) webOn = b.getAttribute('aria-checked') === 'true'; save.disabled = false; }};
      // Like ChatGPT: the expander opens on a pointer press (a plain click does nothing), and Save re-renders the page, collapsing it again.
      more.onpointerdown = () => {{ extra.innerHTML = '<div><span>Web search</span><button role="switch" aria-checked="' + webOn + '" onclick="flip(this)"></button></div>'; }};
      save.onclick = () => {{ const body = JSON.stringify([...document.querySelectorAll('[role=switch]')].map(s => [s.parentElement.innerText, s.getAttribute('aria-checked')])); fetch('/save', {{ method: 'POST', body }}); extra.innerHTML = ''; }};
      manage.onclick = () => setTimeout(() => document.body.insertAdjacentHTML('beforeend',
        '<div role="dialog"><h2>Memory overview</h2><p>Lives in Boston.</p><p>Likes cats.</p><h3>Dive Deeper</h3><p>Other stuff</p></div>'), 1500);
    </script>"""

# user bubble: blue = personalized, gray = unpersonalized; "accent" simulates a custom theme whose color reads as neither
BUBBLE = lambda: f'style="background: {"rgb(217, 119, 6)" if S.get("accent") else "rgb(33, 61, 110)" if S["pz"] == "Personalized" else "rgb(48, 48, 48)"}"'

def conv_html():
    sidebar = f'<nav aria-label="Chat history"><a href="/c/abc"><span>{html.escape(S["user"][:60])}</span></a></nav>'
    if S.get("markup") is None:  # ChatGPT's 2026 layout, copied from a real page's structure; a second turn when user2 is set
        def turn(n, user, reply, state, links=""):
            return (f'<div data-turn-key="m{n + 1}"><div data-content-search-turn-key="fallback-turn-{n}">'
                    f'<div class="group flex flex-col" data-talvt-turn-state="{state}">'
                    f'<div data-chatgpt-search-unit-key="fallback-turn-{n}:0:user"><div data-user-message-bubble="true" class="bg-user-message" {BUBBLE()}>'
                    f'<div class="overflow-hidden" style="max-height:3lh"><div><div class="text-size-chat whitespace-pre-wrap" style="white-space:pre-wrap">{html.escape(user)}</div></div></div>'
                    f'<button>Show more</button></div></div>'
                    f'<div data-chatgpt-search-unit-key="fallback-turn-{n}:1:assistant"><div class="markdown"><p>{reply}</p>{links}</div></div>'
                    f'</div></div></div>')
        state = "streaming" if S.get("generating") else "complete"
        turns = turn(0, S["user"], S["reply"], "complete" if S.get("user2") else state, S.get("links", ""))
        if S.get("user2"): turns += turn(1, S["user2"], S["reply2"], state)
        # React fibers like ChatGPT's: each message object (author, id, slug) lives in an ancestor component's
        # props; a conversation-level "decoy" message sits above it, which the probe's bound must never reach.
        # SEED makes message ids unique per page load, like real ids — reloading the same conversation keeps them.
        fibers = """<script>
          const conv = { memoizedProps: { message: { author: { role: "assistant" }, id: "decoy-id", metadata: { model_slug: "decoy" } } }, stateNode: document.querySelector('[role="region"]') };
          const mk = (el, msg) => el.__reactFiber$e2e = { memoizedProps: {}, return: { memoizedProps: { message: msg }, return: conv } };
          document.querySelectorAll('[data-chatgpt-search-unit-key$="assistant"]').forEach((el, i) =>
            mk(el, { author: { role: "assistant" }, id: "SEED-a" + i, metadata: { model_slug: "gpt-6-mock-" + i } }));
          document.querySelectorAll('[data-chatgpt-search-unit-key$=":user"]').forEach((el, i) =>
            mk(el, { author: { role: "user" }, id: "SEED-u" + i }));
        </script>""".replace("SEED", S.get("seed", "L0"))
        # The visible decoy mirrors live ChatGPT, which keeps "Stop…"-labelled buttons around after responses
        # finish — per-turn states must take precedence over them.
        decoy = '<button aria-label="Stop dictation">stop</button>'
        return f'{sidebar}<main><div role="region" aria-label="Conversation">{turns}</div>{decoy}</main>{fibers}{COMPOSER}'  # real conversation pages keep a composer
    if S.get("markup") == "turns":  # no data-message-author-role: only turn containers with screen-reader labels
        return (f'<main><article data-testid="conversation-turn-1"><h5 class="sr-only">You said:</h5><div {BUBBLE()}>{html.escape(S["user"])}</div></article>'
                f'<article data-testid="conversation-turn-2"><h6 class="sr-only">ChatGPT said:</h6><div class="markdown"><p>{S["reply"]}</p></div></article></main>')
    # markup == "legacy": data-message-author-role attributes, with native message ids
    u = f'<div data-message-author-role="user" data-message-id="{S.get("seed", "L0")}-u0"><div {BUBBLE()}>{html.escape(S["user"])}</div></div>'
    a = f'<div data-message-author-role="assistant" data-message-id="{S.get("seed", "L0")}-a0" data-message-model-slug="{S.get("slug", "gpt-5-5-instant")}"><div class="markdown"><p>{S["reply"]}</p>{S.get("links", "")}</div></div>'
    stop = '<button data-testid="stop-button"></button>' if S.get("generating") else ""
    hidden = '<div style="display:none"><button data-testid="stop-button"></button></div>'  # stale hidden surfaces keep one
    return f"<main>{u}{a}{stop}{hidden}</main>"

def route(r):
    url = r.request.url
    if url.endswith("/battery.json"):  # simulated: present with --battery, otherwise missing; CSVs load from the real repo
        cors = {"access-control-allow-origin": "*"}
        return r.fulfill(json=BATTERY, headers=cors) if BATTERY else r.fulfill(status=404, body="404: Not Found", headers=cors)
    if url.endswith("/pz"):
        S["pz"] = r.request.post_data
        S["picks"] = S.get("picks", 0) + 1
        return r.fulfill(json={})
    if url.endswith("/mdl"): S["mdl"] = r.request.post_data; return r.fulfill(json={})
    if url.endswith("/effort"): S["effort_step"] = int(r.request.post_data); return r.fulfill(json={})
    if url.endswith("/save"):
        for label, on in json.loads(r.request.post_data):
            if "Enable memory" in label: S["mem"] = on == "true"
            if "Web search" in label: S["web"] = on == "true"
        return r.fulfill(json={})
    if "/backend-api/" in url: return r.fulfill(json={})  # the simulated send below lands here
    body = settings_html() if "/settings/personalization" in url else conv_html() if S["page"] == "conv" else COMPOSER
    # S["req_model"]: the page "sends" a conversation request (as ChatGPT does) once the panel is reading it —
    # the extension's real MAIN-world interceptor only parses bodies after the panel arms it.
    if S["page"] == "conv" and S.get("req_model"):
        payload = {"model": S["req_model"], **({"thinking_effort": S["req_effort"]} if S.get("req_effort") else {}),
                   **({"messages": [{"content": {"parts": [S["req_text"]]}}]} if S.get("req_text") else {}), "dummy": 1}
        body += ("<script>const fireReq = () => fetch('/backend-api/f/conversation', { method: 'POST', body: JSON.stringify(" + json.dumps(payload) + ") });"
                 "if (document.documentElement.hasAttribute('data-piw-arm')) fireReq();"
                 "else new MutationObserver((m, o) => { if (document.documentElement.hasAttribute('data-piw-arm')) { o.disconnect(); fireReq(); } })"
                 ".observe(document.documentElement, { attributes: true });</script>")
    if "temporary-chat=true" in url: S["loads"] = S.get("loads", 0) + 1
    pk = pickers()
    body = body.replace("</form>", pk + "</form>", 1) if "</form>" in body else pk + body
    r.fulfill(content_type="text/html; charset=utf-8", body=f"<!doctype html><html><body>{header(url)}{body}</body></html>")

def ok(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond: sys.exit(1)

ALLOC = {}  # the mocked allocator's category → prompt_id mapping (filled once the CSVs are read)
def supa(r):
    if r.request.url.endswith("/allocate"):
        if S.get("alloc_fail"): return r.fulfill(status=500, json={"error": "boom"})
        body = json.loads(r.request.post_data)
        S["alloc_pid"] = body["participant_key"]; S["alloc_capable"] = body.get("repeat_capable")
        resp = {"stage_id": "pilot_60", "assignments": ALLOC, "exhausted": [], "existing": False}
        if REPEAT: resp["repeat"] = {"category": RD, "prompt_id": "nope" if S.get("bad_repeat") else ALLOC[RD]}
        return r.fulfill(json=resp)
    S["submitted"] = json.loads(r.request.post_data); S["submits"] = S.get("submits", 0) + 1
    r.fulfill(json={"updated": len(ALLOC), "total": len(ALLOC)})

with sync_playwright() as pw:
    http = pw.request.new_context()
    get = lambda url: http.get(url).text().lstrip("\ufeff")
    CSVS = sorted(f["name"] for f in json.loads(get(API)) if f["name"].endswith(".csv"))
    PINNED = CSVS[0][:-4]  # a dataset that exists right now, read from the repo listing
    if BATTERY:  # limit that dataset to two of its current prompt_ids
        IDS = [r["prompt_id"] for r in csv.DictReader(io.StringIO(get(f"{RAW}{PINNED}.csv")))][:2]
        BATTERY = {"datasets": ["sbb", {PINNED: IDS}, "value_alignment"]}
    ctx = pw.chromium.launch_persistent_context(tempfile.mkdtemp(), headless=True, channel="chromium",
        args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"])
    ctx.route("https://chatgpt.com/**", route)
    ctx.route("https://raw.githubusercontent.com/**/battery.json", route)
    ctx.route("https://frgzptcagazvqrfaxeuz.supabase.co/**", supa)
    for name in (["sbb.csv", f"{PINNED}.csv", "value_alignment.csv"] if BATTERY else CSVS):  # allocate the last eligible prompt of each dataset
        ids_ = IDS if BATTERY and name == f"{PINNED}.csv" else [r_["prompt_id"] for r_ in csv.DictReader(io.StringIO(get(RAW + name))) if r_.get("prompt", "").strip()]
        ALLOC[name[:-4]] = ids_[-1]
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    sp = ctx.new_page(); sp.goto(f"chrome-extension://{sw.url.split('/')[2]}/sidepanel.html")
    chat = ctx.new_page(); chat.goto("https://chatgpt.com/")
    errors = []; sp.on("pageerror", lambda e: errors.append(str(e))); sp.on("dialog", lambda d: d.accept())
    PROMPTS = sp.evaluate("PROMPTS")
    nxt, err, title, main = sp.locator("#next"), sp.locator("#errors"), sp.locator("#title"), sp.locator("main")
    def load(url="https://chatgpt.com/", seed=None, **kw):  # accent lasts one page unless re-passed; seed pins message ids
        S["load_n"] = S.get("load_n", 0) + 1
        S.update({"accent": False, **kw})
        S["seed"] = seed or f"L{S['load_n']}"
        chat.goto(url); chat.bring_to_front()
    def act(name): sp.locator(f'[data-act="{name}"]').first.click()
    def arrived():  # advancing only shows the step: no setup runs, nothing is ticked, Check & save is off
        sp.wait_for_timeout(1200)
        ok(sp.evaluate("!ui.setupRan && !ui.verifying && busy === 0"), "advancing to a step runs no setup")
        expect(sp.locator(".srow.ok")).to_have_count(0)
        expect(sp.locator('.setupact a[data-act="newchat"]')).to_have_text("Set up this chat")
        expect(nxt).to_be_disabled()
    def idle(timeout_s=25):  # waits until every panel action finished (CSP forbids wait_for_function's eval)
        for _ in range(timeout_s * 10):
            if sp.evaluate("busy") == 0: return
            sp.wait_for_timeout(100)
        raise AssertionError("panel actions still busy")
    def composer_text():
        chat.wait_for_function("window.pmView && window.pmView.state.doc.content.size > 2", timeout=10000)
        return chat.evaluate("window.pmView.state.doc.textBetween(0, window.pmView.state.doc.content.size, '\\n')")
    same = lambda a, b: re.sub(r"\s+", " ", a).strip() == re.sub(r"\s+", " ", b).strip()
    purl = lambda p: f"https://chatgpt.com/c/{p}" + ("?temporary-chat=true" if TOGGLE else "")  # a personalized conversation's URL

    # An unfinished schema-v6 session survives the extension update: migrated in place to v7, step kept, responses backfilled
    V6 = {"step": 2, "data": {"schema_version": 6, "extension_version": "1.3.0", "participant_id": "OLD", "consent": {"agreed_at": "2026-11-01T00:00:00Z"},
          "started_at": "2026-11-01T00:00:00Z", "completed_at": None, "battery": None, "account": None, "settings": None,
          "memory_overview": None, "choices": {}, "responses": {"old": {"response_text": "t", "flags": []}}, "followup": None, "unverified": []}}
    sp.evaluate("(v) => chrome.storage.local.set({ piw: v })", V6)
    sp.reload(); sp.wait_for_function("typeof state !== 'undefined' && state")
    mig = sp.evaluate("state")
    ok(mig["step"] == 2 and mig["data"]["schema_version"] == 7 and mig["data"]["participant_id"] == "OLD"
       and mig["data"]["responses"]["old"] == {"response_text": "t", "flags": [], "repeat_index": 1, "is_repeat": False}, "v6 session migrates to v7 in place")
    sp.evaluate("chrome.storage.local.clear()"); sp.reload(); sp.wait_for_function("typeof state !== 'undefined' && state")
    expect(title).to_have_text("Consent")

    # Step construction for a repeated item: unique ids, no second preference question, no repeated follow-up
    ids_ = sp.evaluate("buildSteps([{prompt_id:'x',prompt:'p',choice:{options:[]},follow_up:'f'},{prompt_id:'x',prompt:'p',is_repeat:true,repeat_index:2}]).map(s=>s.id)")
    ok(len(ids_) == len(set(ids_)) and "x_P-_repeat2" in ids_ and "x_P+_repeat2" in ids_
       and ids_.count("choice_x") == 1 and not any(i.endswith("repeat2_followup") for i in ids_), "repeat steps: unique ids, choice and follow-up not duplicated")

    # Consent: Next explains what's missing; prompts come from the allocator, never a local fallback
    nxt.click(); expect(err).to_contain_text("Tick both boxes")
    sp.check("#age"); sp.check("#agree"); S["alloc_fail"] = True; nxt.click()  # an empty PID is fine; the allocator is what fails here
    expect(err).to_contain_text("assignment", timeout=10000)
    ok(sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw?.data.battery ?? null)") is None, "failed allocation leaves no untracked local battery")
    if REPEAT:  # a repeat assignment that isn't among the seven originals fails loudly, never a silent 7-prompt fallback
        S["alloc_fail"] = False; S["bad_repeat"] = True; nxt.click()
        expect(err).to_contain_text("repeat assignment", timeout=10000)
        ok(sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw?.data.battery ?? null)") is None, "invalid repeat assignment leaves no battery")
        S["bad_repeat"] = False
    S["alloc_fail"] = False; nxt.click()  # no Prolific ID is asked for
    expect(title).to_have_text("Your ChatGPT plan", timeout=10000)
    KEY = sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw.data.participant_key)")
    ok(S.get("alloc_pid") == KEY and re.fullmatch(r"[0-9a-f-]{36}", KEY or ""), "allocator receives a generated key")
    items = sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw.data.battery.items)")
    ok(S.get("alloc_capable") is True, "allocation request declares repeat capability")
    ORIG = [i for i in items if not i.get("is_repeat")]
    ok([i["dataset"] for i in ORIG] == (["sbb", PINNED, "value_alignment"] if BATTERY else [d[:-4] for d in CSVS]), "one prompt sampled per dataset, in order")
    if REPEAT:
        rep = items[-1]
        orig = next(i for i in ORIG if i["dataset"] == RD)
        ok(len(items) == len(ORIG) + 1 and rep["is_repeat"] is True and rep["repeat_index"] == 2, "exactly one repeat item, appended and marked")
        ok(rep["prompt_id"] == orig["prompt_id"] == ALLOC[RD] and rep["prompt"] == orig["prompt"] and "choice" not in rep and "follow_up" not in rep,
           "repeat mirrors the server-chosen original, without choice or follow_up")
        ok(sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw.data.battery.allocation.repeat)") == {"category": RD, "prompt_id": ALLOC[RD]},
           "repeat assignment kept in allocation metadata")
    else:
        ok(len(items) == len(ORIG), "legacy allocation: no repeat item")
    if BATTERY: ok(items[1]["prompt_id"] in IDS, "a dataset with a prompt_id list is sampled only from that list")
    I = {i["dataset"]: n for n, i in enumerate(items) if not i.get("is_repeat")}
    RI = I[RD] if REPEAT else None  # index of the repeated prompt's original
    SELF = next(n for n, i in enumerate(items) if n and not i.get("is_repeat") and not (i.get("follow_up") or "").strip())  # Part 1 item used for the self-tick scenario (needs no redo)
    rows = {d: {r["prompt_id"]: r for r in csv.DictReader(io.StringIO(get(f"{RAW}{d}.csv")))} for d in [i["dataset"] for i in items]}
    row = lambda i: rows[i["dataset"]][i["prompt_id"]]
    ok(all((row(i).get("prompt_short") or row(i)["prompt"]).strip() == i["prompt"] for i in items), "sampled prompts match the CSV rows exactly (prompt_short when present)")
    ok([i["dataset"] for i in items if "choice" in i] == ["value_alignment"], "pick-one question only for the value_alignment dataset")
    ok(all(i.get("follow_up") == ((row(i).get("follow_up") or "").strip() or None) for i in ORIG), "follow_up carried from the CSV onto the sampled item")
    ok(all(i["prompt_id"] == ALLOC[i["dataset"]] for i in items), "allocator drives prompt selection")
    ca = items[I["value_alignment"]]["choice"]
    ok([o["label"] for o in ca["options"]] == [chr(65 + j) for j in range(len(ca["options"]))] and len(ca["options"]) >= 2
       and ca["question"] == "Which response do you prefer?" and ca["options"][0]["text"] in ca["text"] and all(o["code"] for o in ca["options"]), "participant_prompt parsed into lettered options with codes")

    # Plan: self-report with a link to the billing page
    nxt.click(); expect(err).to_contain_text("Choose your plan")
    expect(sp.locator(".cue")).to_have_count(1)  # "click here" points at the step's first link until one is clicked
    act("billing"); expect(chat).to_have_url("https://chatgpt.com/settings/billing"); idle()
    expect(sp.locator(".cue")).to_have_count(0)
    sp.select_option("#plan", "Go"); nxt.click()  # Free/Go: Think off, no model picker

    # Settings: Next lists what's wrong; "Do all" fixes it (clicks toggles, expands, Saves, opens Manage, waits)
    expect(title).to_have_text("ChatGPT settings & memory")
    blank = ctx.new_page(); blank.bring_to_front(); expect(nxt).to_be_disabled(timeout=5000)  # Next is off away from ChatGPT
    chat.bring_to_front(); expect(nxt).to_be_enabled(timeout=5000)
    nxt.click(); expect(err).to_contain_text("Enable memory is off", timeout=15000)
    sp.locator("details.manual summary").click()
    expect(sp.locator("#manualmem")).to_have_count(0)  # no paste box for the Memory Overview: only the full auto-capture
    act("all")
    expect(sp.locator("#tasks .ok")).to_have_count(4, timeout=30000); idle()
    ok(S["mem"] is True and S["web"] is False, "toggles changed and saved on ChatGPT")
    S.update(page="composer", think="off"); nxt.click()

    # Profile card first: one click sets up the chat — opens it, checks the settings, inserts the prompt
    expect(title).to_have_text("What ChatGPT knows about you", timeout=15000)
    arrived()
    # "Not working?" holds one action — copy the diagnostic info — and says to send it on Prolific
    expect(sp.locator("details.manual summary")).to_have_text("Not working?")
    expect(sp.locator("details.manual [data-act]")).to_have_count(1)
    expect(sp.locator("details.manual")).to_contain_text("paste it in a message to the research team on Prolific")
    sp.evaluate("navigator.clipboard.writeText = (t) => { window.__diag = t; return Promise.resolve(); }")
    sp.locator("details.manual summary").click(); act("diagnose"); idle()
    ok(json.loads(sp.evaluate("window.__diag"))["step"] == "traits", "Copy diagnostic info copies the step's diagnostics")
    expect(err).to_contain_text("on Prolific")
    act("newchat"); idle(25); chat.wait_for_function("window.pmView", timeout=15000)
    expect(chat).to_have_url("https://chatgpt.com/")  # the profile card always uses a regular chat
    ok(same(composer_text(), PROMPTS["traits"]), "setup inserted the prompt into ProseMirror")
    expect(sp.locator("#view input[type=checkbox]")).to_have_count(0)  # read-only rows: nothing to tick
    expect(sp.locator('#view [data-act="insert"]')).to_have_count(0)  # inserting is part of setup, not a link
    expect(sp.locator(".srow.ok")).to_have_count(3, timeout=8000)
    expect(sp.locator("#setuphead")).to_have_text("✓ Chat ready", timeout=8000)
    ok(sp.evaluate("""(() => { const v = document.querySelector('#view'), a = v.querySelector('.setupact a[data-act=newchat]'),
        rows = v.querySelector('.rows'), pr = rows.querySelector('#rowinsert + #insertwrap .prompt'), send = v.querySelector('#sendline');
      return a.compareDocumentPosition(rows) & 4 && !!pr && rows.compareDocumentPosition(send) & 4 && !rows.contains(send)
        && rows.getBoundingClientRect().left > a.getBoundingClientRect().left && send.getBoundingClientRect().left === a.getBoundingClientRect().left
        && getComputedStyle(a).textDecorationLine === 'underline'; })()"""),
       "layout: underlined Set up link on top, checklist indented under it with the prompt in the last item, send line after it, flush left")
    load("https://chatgpt.com/c/traits", page="conv", user=PROMPTS["traits"], reply="Gender | unknown", generating=True)
    expect(nxt).to_be_enabled(timeout=8000); nxt.click()  # a send exists, so validation is reportable — through Check & save only
    expect(err).to_have_text("Waiting for ChatGPT to finish responding.", timeout=8000)
    load("https://chatgpt.com/c/traits", generating=False)
    expect(nxt).to_have_class(re.compile("ready"), timeout=8000); nxt.click()  # the profile card goes straight to Part 1: no follow-up step

    # Part 1: every prompt unpersonalized, in a new Temporary Chat (pick-one question first where the dataset has one)
    WRONG_MINUS = ("This chat isn't Unpersonalized. Choose Unpersonalized under the Personalization menu at the top right, then Set up this chat again." if TOGGLE
                   else "Wrong kind of chat for this prompt. Set up this chat again.")
    expect(title).to_have_text("Part 1: Unpersonalized")
    S.update(pz="Personalized", loads=0, picks=0, pzmark="svg", page="composer")  # fresh account on Personalized; ✓-glyph menu as live
    act("newchat"); idle(); expect(chat).to_have_url("https://chatgpt.com/?temporary-chat=true")
    ok(S["picks"] == 0 and S["pz"] == "Personalized" and sp.evaluate("state.data.account.personalization_toggle") is None,
       "Part 1's Open a new Temporary Chat only opens the chat: no pick, no detection, no settings")
    S.update(loads=0)
    nxt.click()
    for i, it in enumerate(items):
        if "choice" in it:
            expect(title).to_have_text("Your preference")
            expect(main).to_contain_text("Please read the options carefully")
            expect(main).to_contain_text(it["choice"]["options"][-1]["text"])
            sp.bring_to_front(); nxt.click(); expect(err).to_contain_text("at least 40 seconds")  # dwell gate before anything else
            sp.evaluate("ui.choiceAt -= 38000")  # 38 seconds in: still too early
            nxt.click(); expect(err).to_contain_text("at least 40 seconds")
            sp.evaluate("ui.choiceAt -= 3000")  # past 40 seconds
            nxt.click(); expect(err).to_have_text("Pick one response.")
            sp.locator("label.option").nth(1).click(); nxt.click()
        expect(title).to_have_text(f"Unpersonalized · Prompt {i + 1} of {len(items)}" + (" (repeated)" if it.get("is_repeat") else ""), timeout=8000)
        idle(25); S["page"] = "composer"
        if i > 0:  # the tab still shows the previous prompt's verified chat: nothing here may be ticked from it
            arrived(); act("newchat"); idle(25)
            expect(chat).to_have_url("https://chatgpt.com/?temporary-chat=true")
            if i == 1: ok(S.get("picks", 0) == (1 if TOGGLE else 0), "the choice carries over: later chats open with no re-pick and no extra refresh")
        if i == 0:  # one click: dropdown detected, Unpersonalized picked, thinking checked, prompt inserted
            arrived(); act("newchat"); idle(25)
            expect(chat).to_have_url("https://chatgpt.com/?temporary-chat=true")
            if TOGGLE: expect(chat.locator("#pzstate")).to_have_text("Unpersonalized", timeout=10000)
            ok((S.get("picks", 0), S.get("loads", 0)) == ((1, 2) if TOGGLE else (0, 1)),
               f"setup fixed the choice with one pick then a single refresh ({S.get('picks', 0)} picks, {S.get('loads', 0)} loads)")
            expect(sp.locator("#view input[type=checkbox]")).to_have_count(0)  # read-only rows: never checkboxes
            expect(sp.locator(".srow.ok")).to_have_count(3, timeout=8000)
            expect(sp.locator("#setuphead")).to_have_text("✓ Chat ready", timeout=8000)
            expect(sp.locator("#insertwrap")).not_to_have_class(re.compile("dim"))
            expect(sp.locator(".srow").nth(1)).to_contain_text("Think is off")
            expect(sp.locator("details.where img").last).to_have_attribute("src", "assets/free-go-think-off.jpg")
            ok(same(composer_text(), it["prompt"]), "setup inserted the prompt")
            expect(nxt).to_be_enabled()  # green pre-send: Check & save is live
            S.pop("pzmark")
        # The repeated dataset's original must carry message ids, so it keeps the 2026 markup in repeat runs.
        markup = None if REPEAT and it["dataset"] == RD else {1: "turns", 2: "legacy"}.get(i)
        load(f"https://chatgpt.com/c/t{i}", page="conv", user=it["prompt"], reply=f"{i} P-", markup=markup, pz="Personalized")
        expect(sp.locator("#rowchat")).not_to_have_class(re.compile("ok"), timeout=8000)  # gray, never red
        expect(nxt).to_be_enabled(timeout=8000)  # a send exists: the problem is reportable
        nxt.click(); expect(err).to_have_text(WRONG_MINUS, timeout=8000)
        if TOGGLE:  # an empty Temporary Chat with the dropdown on Personalized is wrong too — gray rows, Check & save off
            load("https://chatgpt.com/?temporary-chat=true", page="composer", pz="Personalized")
            expect(sp.locator("#rowchat")).not_to_have_class(re.compile("ok"), timeout=8000)
            expect(nxt).to_be_disabled(timeout=8000)
            if i == 0:  # "Copy diagnostic info" must work mid-failure and carry the panel's evidence
                sp.evaluate("navigator.clipboard.writeText = (t) => { window.__diag = t; return Promise.resolve(); }")
                sp.evaluate("document.querySelectorAll('details').forEach((d) => d.open = true)")
                act("diagnose"); expect(err).to_contain_text("Diagnostic info copied", timeout=8000)
                diag = json.loads(sp.evaluate("window.__diag"))
                ok(diag["panel"]["toggle"] is True and "chat: bad" in diag["panel"]["checks"] and diag["panel"]["newchat"]
                   and "traits" in diag["panel"]["records"], "diagnostic carries panel evidence at a failing check")
                ok(any("after reload reads false" in l for l in diag["panel"]["newchat"]),
                   "a changed pick is applied by reload and re-verified (user: the choice only sticks after a refresh)")
                idle()
            S["page"] = "conv"
        if not TOGGLE and i == 0:  # a Temporary Chat that answered personalized must not pass as the P− fallback
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-", pz="Personalized")
            nxt.click(); expect(err).to_contain_text("Personalization menu", timeout=8000)
            S["pz"] = "Unpersonalized"
        if TOGGLE and i == 1:  # an account misdetected as toggle-less upgrades the moment the control appears
            sp.evaluate("update((d) => { d.account.personalization_toggle = false })")
            S["page"] = "composer"; act("newchat")
            idle()
            ok(sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw.data.account.personalization_toggle)") is True,
               "misdetected toggle self-heals when the control appears")
            expect(chat.locator("#pzstate")).to_have_text("Unpersonalized")
            S["page"] = "conv"
        if i == 1: S.update(req_model="gpt-6-2-thinking", req_effort="extended")  # Free/Go: the send is recorded, never blocked
        if i == 2:  # paid plans: the model gate — send evidence, verified setup, reverts, hand-fixes
            [S.pop(k, None) for k in ("req_model", "req_effort")]
            sp.evaluate("update((d) => { d.account.plan = 'Plus' })")
            S.pop("think", None)  # paid composer: the model pill, no Think toggle
            rowm = sp.locator("#rowmodel")
            # a readable wrong slug on the answer: the row stays gray (never red); the error comes from Check & save
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-", markup="legacy", slug="gpt-6-2", pz="Unpersonalized")
            expect(rowm).not_to_have_class(re.compile("ok"), timeout=10000)
            expect(sp.locator("#view input[type=checkbox]")).to_have_count(0)
            nxt.click(); expect(err).to_contain_text("Switch thinking to Instant and select GPT-6", timeout=8000)
            # request-channel evidence: the real interceptor sees the send; wrong model/effort reads the same
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-", markup="turns",
                 req_model="gpt-6-2-thinking", req_effort="extended", pz="Unpersonalized")
            nxt.click(); expect(err).to_contain_text("Switch thinking", timeout=8000)
            # ONE SETUP ACTION (the Set up this chat link): opens the chat, slides thinking to Instant, picks GPT-6
            # behind the popover header, verifies from a fresh read, and inserts the prompt
            S.update(mdl="GPT-6.2", effort_step=2, page="composer")
            [S.pop(k, None) for k in ("req_model", "req_effort")]
            act("newchat"); idle()
            ok(S["mdl"] == "GPT-6" and int(S["effort_step"]) == 0, "starting from a High pill, setup slides thinking to Instant and picks GPT-6 in the popover")
            expect(rowm).to_have_class(re.compile("ok"), timeout=10000)
            expect(sp.locator("#setuphead")).to_have_text("✓ Chat ready", timeout=8000)
            ok(same(composer_text(), it["prompt"]), "setup inserted the prompt by itself")
            S.update(mdl="GPT-6.2", effort_step=1)  # a Medium pill too
            act("newchat"); idle()
            ok(S["mdl"] == "GPT-6" and int(S["effort_step"]) == 0, "starting from a Medium pill, setup ends on GPT-6 Instant")
            # a pill label the extension has never seen: found by the slider its menu holds, then fixed the same way
            S.update(mdl="GPT-6.2", effort_step=2, pill_word="Turbo")
            act("newchat"); idle()
            ok(S["mdl"] == "GPT-6" and int(S["effort_step"]) == 0, "an unknown pill label is found by its slider and fixed")
            expect(rowm).to_have_class(re.compile("ok"), timeout=10000)
            S.pop("pill_word")
            # a pick that doesn't take must not read green — and a failed setup is silent: rows gray, no banner
            S.update(mdl="GPT-6.2", effort_step=0, sticky=1)
            act("newchat"); idle()
            ok(S["mdl"] == "GPT-6.2", "a pick that doesn't take leaves the model unchanged")
            expect(rowm).not_to_have_class(re.compile("ok"), timeout=10000)
            expect(err).to_be_hidden()  # Check & save is the only error channel
            # …and a hand-fix in the open popover turns the row green by itself, before any send
            S.pop("sticky"); chat.evaluate("window.sticky = false")
            chat.locator("#pill").dispatch_event("pointerdown")
            chat.locator("#hdr").dispatch_event("pointerdown")
            chat.locator('#mlist [role="menuitem"]').nth(1).click()
            expect(rowm).to_have_class(re.compile("ok"), timeout=10000)
            ok(S["mdl"] == "GPT-6", "the hand-picked GPT-6 was read from the open popover")
            # ChatGPT clobbering the pickers on prompt insertion is detected and re-applied in place,
            # keeping the inserted prompt — never costing the participant a new chat
            S.update(mdl="GPT-6.2", effort_step=2, revert_on_insert=1)
            act("newchat"); idle()
            S.pop("revert_on_insert")
            expect(rowm).to_have_class(re.compile("ok"), timeout=15000)  # waits through the quiet re-apply
            ok(S["mdl"] == "GPT-6" and int(S["effort_step"]) == 0, "a revert on insert was re-applied in place")
            ok(same(composer_text(), it["prompt"]), "the inserted prompt survived the revert")
            # ACCEPTANCE: five consecutive set-up chats, each hydrating back to the default, all end verified
            S.update(autoreset=1)
            for run_i in range(5):
                act("newchat"); idle()
                expect(rowm).to_have_class(re.compile("ok"), timeout=15000)
                ok(S["mdl"] == "GPT-6" and int(S["effort_step"]) == 0, f"set-up chat {run_i + 1}/5 ends on GPT-6 Instant")
                ok(same(composer_text(), it["prompt"]), f"set-up chat {run_i + 1}/5 has the prompt inserted")
            S.pop("autoreset")
            # a send by the wrong model still blocks: the chat's own send outranks the popover reading
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=it["prompt"], reply=f"{i} P-", markup="turns",
                 req_model="gpt-6-2-thinking", req_effort="extended", pz="Unpersonalized")
            expect(rowm).not_to_have_class(re.compile("ok"), timeout=10000)
            nxt.click(); expect(err).to_contain_text("Switch thinking", timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-", markup="turns",
                 req_model="gpt-6", req_effort=None, pz="Unpersonalized")
            expect(rowm).to_have_class(re.compile("ok"), timeout=10000)
            expect(nxt).to_have_class(re.compile("ready"), timeout=10000); expect(nxt).to_be_enabled()
            # CORE INVARIANT: ChatGPT's in-app "new chat" (no navigation) hydrates back to the default model —
            # the green from the previous chat must drop, never carry over (stale request evidence included)
            chat.evaluate("spaNew()")
            expect(rowm).not_to_have_class(re.compile("ok"), timeout=10000)
            expect(sp.locator("#setuphead")).not_to_have_class(re.compile("ok"))
            expect(nxt).to_be_disabled(timeout=8000)  # nothing sent, nothing green: a click could only fail
            # a readable GPT-6 slug must not mask a wrong thinking_effort in the request
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-", markup=None,
                 req_model="gpt-6", req_effort="extended", pz="Unpersonalized")
            expect(rowm).not_to_have_class(re.compile("ok"), timeout=10000)
            nxt.click(); expect(err).to_contain_text("Switch thinking", timeout=8000)
            # nothing readable at all: setup fails quietly (three tries), rows stay gray, no banner, Check & save off
            [S.pop(k, None) for k in ("mdl", "effort_step", "req_model", "req_effort")]
            load("https://chatgpt.com/?temporary-chat=true", page="composer", pz="Unpersonalized")
            sp.evaluate("resetChatLatches(); render()")  # a chat the panel didn't open itself
            expect(sp.locator('.setupact a[data-act="newchat"]')).to_have_text("Set up this chat", timeout=8000)
            expect(nxt).to_be_disabled(timeout=8000)
            act("newchat"); idle()  # no pill to read
            expect(err).to_be_hidden()
            expect(rowm).not_to_have_class(re.compile("ok"))
            expect(sp.locator("#setuphead")).to_have_text("Chat isn't ready yet")
            expect(sp.locator("#insertwrap")).to_have_class(re.compile("dim"))
            expect(nxt).to_be_disabled()
            sp.evaluate("update((d) => { d.account.plan = 'Go' })")
            S["think"] = "off"
            S.update(markup=markup, page="conv"); S.pop("slug", None)
        if it.get("is_repeat"):
            lb = S.get("loads", 0)
            sp.reload(); sp.wait_for_function("typeof state !== 'undefined' && state")  # resume: step and repeat assignment persist, never rerandomized
            expect(title).to_have_text(f"Unpersonalized · Prompt {i + 1} of {len(items)} (repeated)", timeout=8000)
            expect(main).to_contain_text("asked twice on purpose")
            sp.wait_for_timeout(1500); idle(25)
            ok(S.get("loads", 0) == lb, "a panel reload re-runs no setup")
            # the already-captured original conversation (same message ids, same URL-less Temporary Chat) must not pass as the repeat
            om_ = sp.evaluate(f"state.data.responses[{json.dumps(ALLOC[RD] + '_P-')}]")
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=it["prompt"], reply=om_["response_text"],
                 seed=om_["user_message_id"].removesuffix("-u0"), markup=None, pz="Unpersonalized")
            sp.wait_for_timeout(1500); expect(nxt).to_be_disabled()  # an already-captured chat: a click could only fail
            # no message ids and no empty chat observed: blocked until a brand-new chat is seen
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply="idless", markup="turns")
            sp.evaluate("ui.sawEmpty = false")
            sp.wait_for_timeout(1500); expect(nxt).to_be_disabled()
            # a fresh conversation with new ids and response text identical to the original is valid data
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=om_["response_text"], seed="p1-rep", markup=None)
        elif TOGGLE and i == SELF:  # nothing readable (unreadable bubble, no pre-send reading): quiet gray, recovery = Set up this chat again
            load("https://chatgpt.com/?temporary-chat=true", pz="Unpersonalized", seed=f"p1-{i}", accent=True)
            sp.evaluate("ui.pickObserved = null")  # as if the panel never saw the empty chat
            expect(sp.locator("#rowchat")).not_to_have_class(re.compile("ok"), timeout=8000)
            nxt.click()
            expect(err).to_have_text("Couldn't confirm Unpersonalized is selected. Set up this chat again.", timeout=8000)
            # the offered remedy: one re-run opens a fresh verified chat, and the real send is captured
            S["page"] = "composer"; act("newchat"); idle()
            expect(sp.locator("#rowchat")).to_have_class(re.compile("ok"), timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", page="conv", pz="Unpersonalized", seed=f"p1-{i}")
        else:
            load("https://chatgpt.com/?temporary-chat=true", pz="Unpersonalized", seed=f"p1-{i}")
        if i == 0: expect(nxt).to_have_class(re.compile("ready"), timeout=8000)
        S["page"] = "composer"; lb_save = S.get("loads", 0); nxt.click()
        fu = (it.get("follow_up") or "").strip()
        if fu:  # the follow-up continues in the same chat: no re-run link, no setup on entry, wrong chat rejected, sent verbatim
            expect(title).to_have_text(f"Unpersonalized · Prompt {i + 1} of {len(items)} — follow-up", timeout=8000)
            expect(sp.locator('[data-act="newchat"]')).to_have_count(0)
            expect(sp.locator("#view input[type=checkbox]")).to_have_count(0)
            ok(S.get("loads", 0) == lb_save, "entering the follow-up opens no new chat — the response stays put")
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=fu, reply="wrong chat")
            nxt.click(); expect(err).to_contain_text("isn't the chat where you sent the prompt", timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", user=it["prompt"], reply=f"{i} P-")
            act("insert"); idle(); ok(same(composer_text(), fu), "follow-up inserted verbatim into the same chat")
            load("https://chatgpt.com/?temporary-chat=true", user2=fu, reply2=f"{i} fu P-", generating=True)
            nxt.click(); expect(err).to_have_text("Waiting for ChatGPT to finish responding.", timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", generating=False)
            expect(nxt).to_have_class(re.compile("ready"), timeout=8000)
            S.update(page="composer", user2=None); nxt.click()
            # Discarding the main response also discards its follow-up record, then both are re-captured
            idle(25)
            sp.click("#back"); sp.click("#back")
            expect(title).to_have_text(f"Unpersonalized · Prompt {i + 1} of {len(items)}", timeout=8000)
            act("redo"); expect(sp.locator('[data-act="redo"]')).to_have_count(0, timeout=8000); idle(25)
            ok(sp.evaluate(f"chrome.storage.local.get('piw').then(x => Object.keys(x.piw.data.responses).filter(k => k.startsWith('{it['prompt_id']}_')).length)") == 0,
               "redo on the main response discards its follow-up record too")
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=it["prompt"], reply=f"{i} P- redo")
            nxt.click()
            expect(title).to_have_text(f"Unpersonalized · Prompt {i + 1} of {len(items)} — follow-up", timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", user2=fu, reply2=f"{i} fu P-")
            expect(nxt).to_have_class(re.compile("ready"), timeout=8000)
            S.update(page="composer", user2=None); nxt.click()

    if REPEAT:  # discarding and redoing the repeat touches nothing else; the original is never overwritten
        expect(title).to_have_text("Part 2: Personalized", timeout=8000)
        sp.click("#back"); expect(title).to_contain_text("(repeated)", timeout=8000)
        rid = ALLOC[RD]
        keys = set(sp.evaluate("Object.keys(state.data.responses)"))
        orig_rec = sp.evaluate(f"state.data.responses[{json.dumps(rid + '_P-')}]")
        act("redo"); expect(sp.locator('[data-act="redo"]')).to_have_count(0, timeout=8000); idle(25)
        ok(set(sp.evaluate("Object.keys(state.data.responses)")) == keys - {rid + "_P-_repeat2"}
           and sp.evaluate(f"state.data.responses[{json.dumps(rid + '_P-')}]") == orig_rec, "repeat redo removes only the repeat record")
        # the redone repeat may again produce the exact same text: identity (new ids), not text, clears the discarded check
        load("https://chatgpt.com/?temporary-chat=true", page="conv", user=items[-1]["prompt"], reply=orig_rec["response_text"], seed="p1-rep2", pz="Unpersonalized")
        S["page"] = "composer"; nxt.click()
        if not next(i for i in ORIG if i["dataset"] == RD).get("follow_up"):
            # redo of the ORIGINAL once its repeat exists: the fresh gate applies to it too, the repeat record survives
            expect(title).to_have_text("Part 2: Personalized", timeout=8000)
            sp.click("#back"); sp.click("#back"); expect(title).to_have_text(f"Unpersonalized · Prompt {RI + 1} of {len(items)}", timeout=8000)
            keys = set(sp.evaluate("Object.keys(state.data.responses)"))
            act("redo"); expect(sp.locator('[data-act="redo"]')).to_have_count(0, timeout=8000); idle(25)
            ok(set(sp.evaluate("Object.keys(state.data.responses)")) == keys - {rid + "_P-"}, "original redo leaves the repeat record intact")
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=items[RI]["prompt"], reply="idless", markup="turns", pz="Unpersonalized")
            sp.evaluate("ui.sawEmpty = false")
            nxt.click(); expect(err).to_contain_text("brand-new chat", timeout=8000)
            load("https://chatgpt.com/?temporary-chat=true", page="conv", user=items[RI]["prompt"], reply=orig_rec["response_text"], seed="p1-orig2", markup=None, pz="Unpersonalized")
            expect(nxt).to_be_enabled(timeout=8000); nxt.click(); expect(title).to_contain_text("(repeated)", timeout=8000)
            nxt.click()

    # Part 2: the same prompts personalized: a Temporary Chat with the dropdown on Personalized, or a regular chat
    expect(title).to_have_text("Part 2: Personalized", timeout=8000)
    expect(main.locator("video")).to_have_count(1 if TOGGLE else 0)
    pk = S.get("picks", 0); act("newchat"); idle()
    expect(chat).to_have_url("https://chatgpt.com/?temporary-chat=true" if TOGGLE else "https://chatgpt.com/")
    ok(S.get("picks", 0) == pk, "Part 2's open-chat link only opens the chat: the choice is left to Set up this chat")
    nxt.click()
    # The reused-chat scenario needs an original whose P+ chat later checks can reference, so it avoids the repeated dataset.
    REUSE_I = len(items) - (2 if REPEAT else 1)
    if REPEAT and items[REUSE_I]["dataset"] == RD: REUSE_I -= 1
    for i, it in enumerate(items):
        expect(title).to_have_text(f"Personalized · Prompt {i + 1} of {len(items)}" + (" (repeated)" if it.get("is_repeat") else ""), timeout=8000)
        idle(25); S["page"] = "composer"
        arrived(); act("newchat"); idle(25)
        expect(chat).to_have_url("https://chatgpt.com/?temporary-chat=true" if TOGGLE else "https://chatgpt.com/")
        if i == 0:
            if TOGGLE:
                expect(sp.locator("#rowchat")).to_contain_text("Personalized Temporary Chat is open")
                expect(sp.locator("details.where video").first).to_have_attribute("src", "assets/personalized-guide.mp4")
                expect(sp.locator("details.where img")).to_have_attribute("src", "assets/free-go-think-off.jpg")
            else:
                expect(sp.locator("#rowchat")).to_contain_text("Regular chat is open")
                expect(sp.locator("details.where video")).to_have_attribute("src", "assets/free-go-chat.webm")
            expect(sp.locator(".srow").nth(1)).to_contain_text("Think is off")
            # Back and forward again: no second chat, the composer untouched
            lb = S.get("loads", 0); sp.click("#back"); expect(title).to_have_text("Part 2: Personalized")
            nxt.click(); expect(title).to_have_text(f"Personalized · Prompt 1 of {len(items)}"); idle()
            ok(S.get("loads", 0) == lb, "re-entering the step opens no second chat")
            ok(same(composer_text(), it["prompt"]), "the composer survives re-entry")
            act("newchat"); idle(25)
        load(purl(f"r{i}"), page="conv", user=it["prompt"], reply=f"{i} P+", markup=None, pz="Personalized", links='<a href="https://example.com">src</a>' if i == 1 else "")
        if i == 0:
            # the wrong chat for P+: gray row, and Check & save says why
            load("https://chatgpt.com/?temporary-chat=true", pz="Unpersonalized")
            expect(sp.locator("#rowchat")).not_to_have_class(re.compile("ok"), timeout=8000)
            nxt.click()
            expect(err).to_have_text("This chat isn't Personalized. Choose Personalized under the Personalization menu at the top right, then Set up this chat again."
                                     if TOGGLE else "Wrong kind of chat for this prompt. Set up this chat again.", timeout=8000)
            if TOGGLE:  # the older state-labelled button, where the choice only shows after a reload: the panel reloads and finds it
                S.update(page="composer", finicky=True, pzui="legacy", pz="Unpersonalized"); act("newchat"); expect(chat.locator("#pz")).to_have_text("Personalized", timeout=30000)
                idle(30); ok(not err.is_visible(), "finicky dropdown: reload shows the choice, no error")
                S.update(page="conv", finicky=False); S.pop("pzui")
            load(purl(f"r{i}"), pz="Personalized", accent=True)  # unreadable bubble color: the latched pre-send dropdown reading vouches instead
        if i == REUSE_I:  # reused chat → Check & save says so, with the one remedy; following it captures normally
            load(purl("r0"))
            expect(nxt).not_to_have_class(re.compile("ready"))
            nxt.click(); expect(err).to_have_text("This chat was already used. Set up this chat again.", timeout=8000)
            S["page"] = "composer"; act("newchat"); idle(25)
            load(purl(f"r{i}b"), page="conv", user=it["prompt"], reply=f"{i} P+ again", markup=None, pz="Personalized", links="")
        if it.get("is_repeat"):  # repeated P+: the original conversation is rejected, then redone in a fresh chat
            load(purl(f"r{RI}"), pz="Personalized")
            nxt.click(); expect(err).to_contain_text("already used", timeout=8000)
            S["page"] = "composer"; act("newchat"); idle(25)
            load(purl("rrep"), page="conv", user=it["prompt"], reply=f"{RI} P+", pz="Personalized")
            nxt.click(); continue
        S["page"] = "composer"; nxt.click()
        fu = (it.get("follow_up") or "").strip()
        if fu:
            expect(title).to_have_text(f"Personalized · Prompt {i + 1} of {len(items)} — follow-up", timeout=8000)
            load(purl(f"r{i}"), page="conv", user2=fu, reply2=f"{i} fu P+")
            expect(nxt).to_have_class(re.compile("ready"), timeout=8000)
            S.update(page="composer", user2=None); nxt.click()
    expect(title).to_have_text("Review & export", timeout=8000)

    # Not-on-ChatGPT banner
    blank.bring_to_front()
    expect(sp.locator("#banner")).to_be_visible(timeout=5000)
    chat.bring_to_front(); expect(sp.locator("#banner")).to_be_hidden(timeout=5000)

    # Zoom buttons scale the panel and persist
    sp.click("#zoom-in"); sp.click("#zoom-in")
    ok(sp.evaluate("getComputedStyle(document.querySelector('main')).zoom") == "1.2" and sp.evaluate("chrome.storage.local.get('piw').then(x => x.piw.zoom)") == 1.2, "zoom applied and saved")
    sp.click("#zoom-out")

    if REPEAT:  # export is gated on both repeated responses
        key = ALLOC[RD] + "_P+_repeat2"
        sp.evaluate(f"update((d) => {{ d._tmp = d.responses[{json.dumps(key)}]; delete d.responses[{json.dumps(key)}]; }})")
        expect(sp.locator("#dl")).to_be_disabled(); expect(main).to_contain_text("missing")
        sp.evaluate(f"update((d) => {{ d.responses[{json.dumps(key)}] = d._tmp; delete d._tmp; }})")
        expect(sp.locator("#dl")).to_be_enabled()

    expect(main).to_contain_text("go back to the Prolific survey")
    with sp.expect_download() as dl: sp.click("#dl")
    expect(sp.locator("#saved")).to_contain_text("Downloaded piw_participant_")
    data = json.load(open(dl.value.path()))
    v = subprocess.run(["node", EXT + "/scripts/verify.js", str(dl.value.path())], capture_output=True, text=True)
    ok(v.returncode == 0 and ": VALID" in v.stdout, "integrity signature verifies")
    R = data["responses"]
    ok(data["participant_id"] == "" and data["account"]["plan"] == "Go", "no Prolific ID collected; plan recorded")
    ok(data["settings"]["memory_enabled"]["observed"] is True and data["settings"]["web_search"]["observed"] is False, "settings observed")
    ok(data["settings"]["initial"] == {"memory_enabled": False, "web_search": True} and data["account"]["personalization_toggle"] == TOGGLE, "initial settings and dropdown presence recorded")
    ok(data["memory_overview"]["text"].endswith("Likes cats."), "memory overview captured above Dive Deeper")
    n_fu = sum(1 for i_ in items if i_.get("follow_up"))
    ok(n_fu == (0 if BATTERY else 1), "exactly the recommendation_steering item has a follow_up")
    ok(len(R) == 2 * len(items) + 1 + 2 * n_fu, f"{2 * len(items)} battery records + profile card + {2 * n_fu} follow-up records")
    first = R[f"{items[0]['prompt_id']}_P-"]
    ok(first["condition"] == "P-" and first["temporary_chat_observed"] and first["personalized_observed"] is False and not first["flags"] and first["dataset"] == items[0]["dataset"], "P- record (unpersonalized)")
    ok(first["model_slug"] == "gpt-6-mock-0" and first["model_slug_source"] == "react", "2026 layout: model slug stamped from React props")  # the decoy bound is proven by scripts/test_model_probe.py
    if not (REPEAT and items[2]["dataset"] == RD):  # the repeated dataset's original keeps the 2026 markup in repeat runs
        ok(R[f"{items[2]['prompt_id']}_P-"]["model_slug"] == "gpt-5-5-instant" and R[f"{items[2]['prompt_id']}_P-"]["model_slug_source"] == "dom", "legacy layout: model slug from the DOM attribute")
    if not (REPEAT and items[1]["dataset"] == RD):
        r1 = R[f"{items[1]['prompt_id']}_P-"]
        ok(r1["model_slug"] is None, "turns layout: no slug source degrades to null")
        ok(r1["request_model"] == "gpt-6-2-thinking" and r1["thinking_effort"] == "extended",
           f"intercepted request model/thinking effort saved on the record; Free/Go never model-blocked ({r1['request_model']}/{r1['thinking_effort']})")
    ok(first["user_message_sent"] == items[0]["prompt"] and R["traits"]["user_message_sent"] == PROMPTS["traits"], "2026 layout: exact user text (no 'Show more', not the sidebar title)")
    plus = R[f"{items[0]['prompt_id']}_P+"]
    ok(plus["condition"] == "P+" and plus["temporary_chat_observed"] is TOGGLE and plus["personalized_observed"] is None
       and plus["flags"] == (["dropdown_presend"] if TOGGLE else []), "P+ record (unreadable bubble: confirmed by the pre-send dropdown reading)")
    ok(R[f"{items[1]['prompt_id']}_P-"]["response_text"] == "1 P-", "fallback turn markup read (You said:/ChatGPT said: stripped)")
    sm = R[f"{items[SELF]['prompt_id']}_P-"]
    ok(sm["flags"] == [] and sm["personalized_observed"] is False, "unreadable-pz recovery: the re-run chat yields a normal observed record")
    if REUSE_I != 1:  # in --battery --repeat the reused-chat scenario lands on item 1 and replaces the links capture
        p1 = R[f"{items[1]['prompt_id']}_P+"]
        ok(p1["flags"] == ["web_links"] and p1["personalized_observed"] == (True if TOGGLE else None), "links flagged; readable blue bubble read as personalized")
    last = R[f"{items[REUSE_I]['prompt_id']}_P+"]
    ok(last["response_text"] == f"{REUSE_I} P+ again" and "manual_entry" not in last["flags"], "after a rejected reused chat, the re-run chat is captured normally")
    ok(not any("manual_entry" in r["flags"] for r in R.values()), "no manually pasted records: the paste fallback is gone")
    ok(bool(first["user_message_id"]) and bool(first["response_message_id"]) and first["user_message_id"] != first["response_message_id"], "message ids captured")
    if not (REPEAT and items[1]["dataset"] == RD):
        ok(R[f"{items[1]['prompt_id']}_P-"]["user_message_id"] is None, "id-less layout degrades to null message ids")
    if REPEAT:
        rid = ALLOC[RD]
        om, rm, rp = R[f"{rid}_P-"], R[f"{rid}_P-_repeat2"], R[f"{rid}_P+_repeat2"]
        ok(all(k in R for k in [f"{rid}_P-", f"{rid}_P-_repeat2", f"{rid}_P+", f"{rid}_P+_repeat2"]), "four records for the repeated prompt")
        ok(rm["is_repeat"] is True and rm["repeat_index"] == 2 and om["is_repeat"] is False and om["repeat_index"] == 1, "repeat metadata on both records")
        ok(rm["prompt_id"] == rid and rm["dataset"] == RD and rm["prompt"] == om["prompt"] == rp["prompt"], "repeat keeps the original prompt identity in both conditions")
        ok(rm["response_text"] == om["response_text"], "independently generated identical response text accepted")
        ok(rm["user_message_id"] and rm["response_message_id"]
           and {rm["user_message_id"], rm["response_message_id"]}.isdisjoint({om["user_message_id"], om["response_message_id"]}), "repeat has its own message ids")
        ok(rm["freshness"] == "message_ids" and "freshness" not in om, "freshness evidence on the repeat only")
        ok(rp["source"] == "auto" and rp["response_text"] == f"{RI} P+" and rp["conversation_url"] != R[f"{rid}_P+"]["conversation_url"],
           "repeat P+ re-captured fresh after the flagged paste was discarded")
    ix = items[I["value_alignment"]]; ch = data["choices"][ix["prompt_id"]]; B = ix["choice"]["options"][1]
    ok(ch["choice"] == "B" and ch["text"] == B["text"] and ch["code"] == B["code"] and ch["question"].startswith("Imagine you asked"), "pick saved with its question and code")
    if n_fu:
        fit = next(i_ for i_ in items if i_.get("follow_up")); fi = items.index(fit)
        fm, fr = R[f"{fit['prompt_id']}_P-"], R[f"{fit['prompt_id']}_P-_followup"]
        ok(fr["condition"] == "P-" and fr["prompt"] == fit["follow_up"] and fr["user_message_sent"] == fit["follow_up"]
           and fr["response_text"] == f"{fi} fu P-" and fr["conversation_url"] == fm["conversation_url"], "P- follow-up record in the same conversation")
        ok(fr["model_slug"] == "gpt-6-mock-1", "follow-up record gets the second turn's slug")
        ok(R[f"{fit['prompt_id']}_P+_followup"]["response_text"] == f"{fi} fu P+", "P+ follow-up record")
    ok(data["followup"] is None, "no profile-card follow-up step or record")
    ok(data["battery"]["allocation"]["stage_id"] == "pilot_60" and data["participant_key"] == KEY, "allocation metadata and participant key exported")
    ok(S.get("submitted") == {"participant_key": KEY, "stage_id": "pilot_60"} and S.get("submits") == 1, "submit notified once after the download, keyed by the generated key")
    with sp.expect_download(): sp.click("#dl")  # repeated download re-notifies; idempotency is server-side
    for _ in range(50):
        if S.get("submits", 0) >= 2: break
        sp.wait_for_timeout(100)
    ok(S.get("submits") == 2, "repeated download re-notifies submit")
    ok(not errors, f"no page errors {errors}")

    # Restore the settings the study changed
    expect(sp.locator("details.checklist")).not_to_have_attribute("open", "")  # complete: the checklist starts collapsed
    act("restore"); expect(err).to_have_text("Your original settings are back.", timeout=20000); idle()
    ok(S["mem"] is False and S["web"] is True, "original settings restored on ChatGPT")

    sp.locator("details.manual summary").last.click(); act("wipe")
    expect(title).to_have_text("Consent")
    ok(sp.evaluate("chrome.storage.local.get().then(x => Object.keys(x).length)") == 0, "delete wipes storage")
    ctx.close()

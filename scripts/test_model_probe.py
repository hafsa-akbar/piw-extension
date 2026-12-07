"""Tests stampModelSlugs (sidepanel.js) against mock React fibers: slug and message id are taken from
message-level props matched by author role, the conversation-level bound blocks another turn's message
("decoy"), a miss clears any stale stamp and returns the ancestor prop-key trace, and element-props-only
shapes work too.

Usage: pip install playwright && python3 -m playwright install chromium
       python3 scripts/test_model_probe.py
"""
import re
from pathlib import Path
from playwright.sync_api import sync_playwright

src = (Path(__file__).resolve().parent.parent / "sidepanel.js").read_text()
fn = re.search(r"^function stampModelSlugs\(\) \{[\s\S]*?^\}", src, re.M).group(0)
run = "(() => { " + fn + "; return stampModelSlugs(); })()"

HTML = """
<main id="conv">
  <div data-chatgpt-search-unit-key="t0:0:user" id="u0"></div>
  <div data-chatgpt-search-unit-key="t0:1:assistant" id="a0"></div>
  <div data-chatgpt-search-unit-key="t1:1:assistant" id="a1" data-piw-model-slug="stale" data-piw-message-id="stale"></div>
</main>
<script>
  // conversation-level fiber: holds a *different* message; its stateNode contains 2 assistant elements
  const conv = { memoizedProps: { message: { author: { role: "assistant" }, id: "decoy-id", metadata: { model_slug: "decoy" } } }, stateNode: document.querySelector("#conv") };
  // user message: id but no slug; the message prop two levels up is the assistant's, which the role match must skip
  u0.__reactFiber$x = { memoizedProps: {}, return: { memoizedProps: { message: { author: { role: "user" }, id: "uid-0" } },
    return: { memoizedProps: { message: { author: { role: "assistant" }, id: "aid-0" } }, return: conv } } };
  // turn 0 assistant: message-level slug + id two levels up
  a0.__reactFiber$x = { memoizedProps: {}, return: { memoizedProps: { message: { author: { role: "assistant" }, id: "aid-0", metadata: { model_slug: "real-slug-0" } } }, return: conv } };
  // turn 1 assistant: NO message prop below conv level; the bound must block the decoy, and the stale stamps must clear
  a1.__reactFiber$x = { memoizedProps: {}, return: { memoizedProps: { other: 1 }, return: conv } };
</script>
"""

with sync_playwright() as pw:
    b = pw.chromium.launch()
    p = b.new_page()
    p.set_content(HTML)
    out = p.evaluate(run)
    assert out["slugs"] == ["real-slug-0", None], f"bound failed: decoy leaked or slug missed: {out}"
    assert out["user_ids"] == ["uid-0"] and out["assistant_ids"] == ["aid-0", None], out
    attrs = p.evaluate("""[u0.getAttribute('data-piw-message-id'), a0.getAttribute('data-piw-message-id'),
      a1.getAttribute('data-piw-message-id'), a0.getAttribute('data-piw-model-slug'), a1.getAttribute('data-piw-model-slug')]""")
    assert attrs == ["uid-0", "aid-0", None, "real-slug-0", None], f"stamp wrong or stale stamp not cleared: {attrs}"
    # props-only variant (no fiber, message directly on element props)
    p.set_content('<div data-turn="assistant" id="b"></div><script>b.__reactProps$y = { message: { author: { role: "assistant" }, id: "pid", metadata: { model_slug: "props-slug" } } };</script>')
    out2 = p.evaluate(run)
    assert out2["slugs"] == ["props-slug"] and out2["assistant_ids"] == ["pid"], out2
    # nothing found anywhere: the trace of ancestor prop-key names is returned for diagnostics
    p.set_content('<div data-turn="assistant" id="c"></div><script>c.__reactFiber$z = { memoizedProps: { foo: 1, bar: 2 }, return: { memoizedProps: { baz: 3 } } };</script>')
    out3 = p.evaluate(run)
    assert out3["slugs"] == [None] and out3["trace"] == ["foo,bar", "baz"], out3
    # late-2026 shape: the message no longer sits at p.message but nested in turn containers (turn.messages),
    # as the live fiber trace showed; role matching must hold inside the container too
    p.set_content("""
    <div data-chatgpt-search-unit-key="t0:0:user" id="u"></div>
    <div data-chatgpt-search-unit-key="t0:1:assistant" id="a"></div>
    <script>
      const turn = { turnId: "t0", messages: [
        { author: { role: "user" }, id: "live-u" },
        { author: { role: "assistant" }, id: "live-a", metadata: { model_slug: "gpt-6" } },
      ] };
      u.__reactFiber$w = { memoizedProps: {}, return: { memoizedProps: { turn, other: 1 } } };
      a.__reactFiber$w = { memoizedProps: {}, return: { memoizedProps: { item: { turn } } } };
    </script>""")
    out4 = p.evaluate(run)
    assert out4["slugs"] == ["gpt-6"] and out4["user_ids"] == ["live-u"] and out4["assistant_ids"] == ["live-a"], out4
    # the miss trace lists container-key contents and pathed model/slug-named strings for the next iteration
    p.set_content("""<div data-turn="assistant" id="d"></div>
    <script>d.__reactFiber$v = { memoizedProps: { entry: { modelSlug: "gpt-6-mystery", deep: 1 }, children: { huge: 1 } } };</script>""")
    out5 = p.evaluate(run)
    assert out5["slugs"] == [None] and "entry:{modelSlug,deep}" in out5["trace"][0] and "entry.modelSlug=gpt-6-mystery" in out5["trace"][0], out5
    # live late-2026: no author.role anywhere, but turn-level props carry the requested model at
    # safetyReview.requestModel (nearest hit below the conversation bound); a message slug must still win over it
    p.set_content("""
    <div data-chatgpt-search-unit-key="t0:1:assistant" id="e"></div>
    <script>
      e.__reactFiber$u = { memoizedProps: {}, return: { memoizedProps: { item: { messageId: "x", completed: true } },
        return: { memoizedProps: { safetyReview: { requestModel: "gpt-6-2-thinking" }, turnId: "t0" },
        return: { memoizedProps: { entry: { safetyReview: { requestModel: "decoy-higher" } } } } } } };
    </script>""")
    out6 = p.evaluate(run)
    assert out6["slugs"] == ["gpt-6-2-thinking"] and out6["assistant_ids"] == [None], f"requestModel fallback failed: {out6}"
    p.set_content("""
    <div data-chatgpt-search-unit-key="t0:1:assistant" id="f"></div>
    <script>
      f.__reactFiber$t = { memoizedProps: { message: { author: { role: "assistant" }, id: "mid", metadata: { model_slug: "gpt-6" } } },
        return: { memoizedProps: { turn: { requestModel: "gpt-6-2" } } } };
    </script>""")
    out7 = p.evaluate(run)
    assert out7["slugs"] == ["gpt-6"] and out7["assistant_ids"] == ["mid"], f"message slug must beat requestModel: {out7}"
    b.close()
print("PASS all model-probe checks")

// Runs in the page's own world at document_start so ChatGPT's fetch is wrapped before the app loads.
// Inert until the side panel arms it (data-piw-arm on <html>, set while a study step is reading the page):
// only then does it look at outgoing POST bodies, and all it ever keeps is the requested model name,
// thinking effort and a hash of the sent text — never message content. Findings cross worlds via a <html>
// attribute.
(() => {
  const seen = [];
  // A whitespace-normalized djb2 over the sent message parts: enough to tell "this send was the prompt"
  // without retaining any content.
  const hash = (b) => {
    const parts = (Array.isArray(b.messages) ? b.messages : []).flatMap((m) => m?.content?.parts ?? []).filter((p) => typeof p === "string");
    if (!parts.length) return null;
    const t = parts.join("\n").trim().replace(/\s+/g, " ");
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return h;
  };
  const record = (url, text) => {
    try {
      if (!document.documentElement.hasAttribute("data-piw-arm")) return;
      if (typeof text !== "string" || !text.includes('"model"')) return;
      const b = JSON.parse(text);
      if (typeof b?.model !== "string") return;
      seen.push({
        path: new URL(url, location.href).pathname.slice(0, 80),
        model: b.model.slice(0, 80),
        thinking_effort: typeof b.thinking_effort === "string" ? b.thinking_effort.slice(0, 40) : null,
        text_hash: hash(b),
        at: Date.now(),
      });
      while (seen.length > 5) seen.shift();
      document.documentElement.setAttribute("data-piw-requests", JSON.stringify(seen));
    } catch {}
  };
  const orig = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input?.url ?? "";
      if (typeof init?.body === "string") record(url, init.body);
      else if (input instanceof Request && input.method === "POST" && !init?.body) input.clone().text().then((t) => record(url, t), () => {});
    } catch {}
    return orig.apply(this, arguments);
  };
})();

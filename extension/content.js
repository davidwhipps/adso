// Draws the Adso panel on Goodreads book pages. Everything lives in a shadow
// root so Goodreads' styles can't reach it (and ours can't leak out).

(() => {
  const FORMATS = [
    ["", "None"],
    ["physical", "Physical"],
    ["ebook", "Ebook"],
    ["audiobook", "Audio"],
  ];

  const STYLE = `
    :host { all: initial; }
    .card {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      width: 280px; box-sizing: border-box;
      font: 13px/1.45 -apple-system, system-ui, "Segoe UI", sans-serif; color: #2a2420;
      background: #fffdf8; border: 1px solid #e2d9cc; border-radius: 12px;
      box-shadow: 0 8px 28px rgba(40, 30, 20, .18);
    }
    .head {
      display: flex; align-items: center; gap: 8px; padding: 10px 12px;
      cursor: pointer; user-select: none;
    }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: #b9ada0; flex: none; }
    .dot.in { background: #2f8a4c; }
    .dot.warn { background: #c98a1b; }
    .label { flex: 1; font-weight: 600; }
    .brand { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: #8a7d70; }
    .chev { color: #8a7d70; font-size: 11px; }
    .body { padding: 0 12px 12px; border-top: 1px solid #efe7dc; }
    .collapsed .body { display: none; }
    .note { color: #6f6357; margin: 10px 0 0; }
    .field { margin-top: 12px; }
    .field > span { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #8a7d70; margin-bottom: 4px; }
    .seg { display: flex; border: 1px solid #d8ccbc; border-radius: 8px; overflow: hidden; }
    .seg button {
      flex: 1; border: 0; background: #fff; padding: 6px 2px; font: inherit; font-size: 12px;
      color: #4a4038; cursor: pointer; border-left: 1px solid #e6dccf;
    }
    .seg button:first-child { border-left: 0; }
    .seg button[aria-pressed="true"] { background: #2a2420; color: #fff; }
    .seg button:disabled { cursor: progress; }
    input {
      width: 100%; box-sizing: border-box; font: inherit; padding: 6px 8px;
      border: 1px solid #d8ccbc; border-radius: 8px; background: #fff; color: inherit;
    }
    .tags { display: flex; flex-wrap: wrap; gap: 4px; }
    .tag {
      display: inline-flex; align-items: center; gap: 2px;
      background: #f1e9dd; border-radius: 999px; padding: 1px 4px 1px 9px; font-size: 12px;
    }
    .tag-x {
      border: 0; background: none; color: #8a7d70; cursor: pointer; font: inherit;
      font-size: 14px; line-height: 1; padding: 0 3px; border-radius: 999px;
    }
    .tag-x:hover { color: #b3261e; background: #e9dccb; }
    .empty { color: #8a7d70; font-size: 12px; }
    .tag-input { margin-top: 6px; }
    .foot { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; }
    a, .link { color: #7a4b1e; text-decoration: none; cursor: pointer; background: none; border: 0; font: inherit; padding: 0; }
    a:hover, .link:hover { text-decoration: underline; }
    .status { font-size: 12px; color: #8a7d70; }
    .status.err { color: #b3261e; }
  `;

  let host = null;
  let root = null;
  let current = null; // { goodreadsId, book, baseUrl, match }
  let lastPath = null;

  function goodreadsIdFromPath(path) {
    const m = path.match(/^\/book\/show\/(\d+)/);
    return m ? m[1] : null;
  }

  // ISBNs from the page's JSON-LD, but only when that block describes the
  // book whose page we're on (Goodreads swaps pages client-side, so a stale
  // block from the previous book can linger for a moment).
  function pageIsbns() {
    const heading = document.querySelector("h1")?.textContent?.trim();
    const out = [];
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(el.textContent);
        if (data["@type"] !== "Book" || !data.isbn) continue;
        if (heading && data.name && data.name.trim() !== heading) continue;
        out.push(String(data.isbn));
      } catch (_err) {
        // Ignore malformed blocks.
      }
    }
    return out;
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError || !res) {
            resolve({ ok: false, reason: "error", detail: "Extension was reloaded; refresh the page." });
          } else {
            resolve(res);
          }
        });
      } catch (_err) {
        resolve({ ok: false, reason: "error", detail: "Extension was reloaded; refresh the page." });
      }
    });
  }

  function ensureHost() {
    if (host && document.documentElement.contains(host)) return;
    host = document.createElement("adso-panel");
    root = host.attachShadow({ mode: "open" });
    document.documentElement.appendChild(host);
  }

  function removeHost() {
    host?.remove();
    host = null;
    root = null;
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  async function isCollapsed() {
    try {
      const { collapsed } = await chrome.storage.local.get({ collapsed: false });
      return collapsed;
    } catch (_err) {
      return false;
    }
  }

  async function render({ dot, label, body }) {
    ensureHost();
    const collapsed = await isCollapsed();
    const card = el(
      "div",
      { class: `card${collapsed ? " collapsed" : ""}` },
      el(
        "div",
        {
          class: "head",
          title: "Show or hide",
          onclick: async () => {
            const next = !card.classList.contains("collapsed");
            card.classList.toggle("collapsed", next);
            try {
              await chrome.storage.local.set({ collapsed: next });
            } catch (_err) {
              // Not fatal; the toggle just won't be remembered.
            }
          },
        },
        el("span", { class: `dot ${dot || ""}` }),
        el("span", { class: "label" }, label),
        el("span", { class: "brand" }, "Adso"),
        el("span", { class: "chev" }, "\u25BE"),
      ),
      el("div", { class: "body" }, body),
    );
    root.replaceChildren(el("style", {}, STYLE), card);
  }

  function setupLink(text) {
    return el("button", { class: "link", onclick: () => send({ type: "openOptions" }) }, text);
  }

  function renderProblem(res) {
    if (res.reason === "setup") {
      return render({ dot: "warn", label: "Not connected", body: el("p", { class: "note" }, setupLink("Add your Adso token"), " to see this book's status.") });
    }
    if (res.reason === "token") {
      return render({ dot: "warn", label: "Token rejected", body: el("p", { class: "note" }, "Adso didn't accept the token. ", setupLink("Update it"), ".") });
    }
    if (res.reason === "offline") {
      return render({ dot: "warn", label: "Adso isn't running", body: el("p", { class: "note" }, `Couldn't reach ${res.baseUrl}. Start it with `, el("code", {}, "adso serve"), " or the always-on service.") });
    }
    return render({ dot: "warn", label: "Something went wrong", body: el("p", { class: "note" }, res.detail || "Unknown error.") });
  }

  function renderNotFound(baseUrl) {
    return render({
      label: "Not in your library",
      body: el(
        "p",
        { class: "note" },
        "Adso has no book with this Goodreads ID or ISBN. ",
        el("a", { href: `${baseUrl}/`, target: "_blank", rel: "noopener" }, "Open Adso"),
      ),
    });
  }

  function headerLabel(book) {
    const owned = book.format ? FORMATS.find(([v]) => v === book.format)?.[1] || book.format : null;
    return owned ? `In your library \u00B7 ${owned}` : "In your library";
  }

  function renderBook() {
    const { book, baseUrl, match } = current;
    const status = el("span", { class: "status" });

    const flash = (text, isErr = false) => {
      status.textContent = text;
      status.className = `status${isErr ? " err" : ""}`;
    };

    async function save(fields) {
      flash("Saving\u2026");
      const res = await send({ type: "update", goodreadsId: book.goodreads_id, fields });
      if (!res.ok) {
        flash(res.detail || (res.reason === "offline" ? "Adso isn't running" : "Couldn't save"), true);
        return false;
      }
      current.book = res.data.book;
      current.allTags = res.data.all_tags || current.allTags;
      // Update in place rather than redrawing the whole panel.
      const label = root?.querySelector(".label");
      if (label) label.textContent = headerLabel(current.book);
      flash("Saved");
      setTimeout(() => status.textContent === "Saved" && flash(""), 1800);
      return true;
    }

    const seg = el("div", { class: "seg", role: "group", "aria-label": "Owned format" });
    for (const [value, text] of FORMATS) {
      seg.append(
        el(
          "button",
          {
            type: "button",
            "aria-pressed": String((book.format || "") === value),
            onclick: async (event) => {
              // Capture now: currentTarget is null once the handler awaits.
              const clicked = event.currentTarget;
              const buttons = [...seg.querySelectorAll("button")];
              buttons.forEach((b) => (b.disabled = true));
              const ok = await save({ format: value });
              buttons.forEach((b) => {
                b.disabled = false;
                if (ok) b.setAttribute("aria-pressed", String(b === clicked));
              });
            },
          },
          text,
        ),
      );
    }

    // Tags: removable chips plus an add box that suggests tags already in use.
    const chips = el("div", { class: "tags" });
    const suggestions = el("datalist", { id: "adso-tag-suggestions" });
    const tagInput = el("input", {
      type: "text",
      class: "tag-input",
      placeholder: "Add a tag",
      list: "adso-tag-suggestions",
      autocomplete: "off",
    });

    function drawTags() {
      const tags = current.book.tags || [];
      chips.replaceChildren(
        ...tags.map((tag) =>
          el(
            "span",
            { class: "tag" },
            tag,
            el(
              "button",
              {
                type: "button",
                class: "tag-x",
                title: `Remove ${tag}`,
                "aria-label": `Remove tag ${tag}`,
                onclick: async () => {
                  if (await save({ tags: (current.book.tags || []).filter((t) => t !== tag) })) drawTags();
                },
              },
              "\u00D7",
            ),
          ),
        ),
      );
      if (!tags.length) chips.append(el("span", { class: "empty" }, "No tags"));
      const have = new Set(tags);
      suggestions.replaceChildren(
        ...(current.allTags || []).filter((t) => !have.has(t)).map((t) => el("option", { value: t })),
      );
    }

    async function addTags() {
      // Commas separate several tags; the server lowercases and dedupes.
      const added = tagInput.value.split(",").map((t) => t.trim()).filter(Boolean);
      if (!added.length) return;
      tagInput.disabled = true;
      const ok = await save({ tags: [...(current.book.tags || []), ...added] });
      tagInput.disabled = false;
      if (ok) {
        tagInput.value = "";
        drawTags();
      }
      tagInput.focus();
    }

    tagInput.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep Goodreads' keyboard shortcuts out of the way
      if (e.key === "Enter") {
        e.preventDefault();
        addTags();
      }
    });
    drawTags();

    return render({
      dot: "in",
      label: headerLabel(book),
      body: [
        match === "isbn"
          ? el("p", { class: "note" }, "Matched by ISBN: your catalogued copy is another Goodreads edition.")
          : null,
        // A div, not a label: a label would forward clicks on its caption to the
        // first button ("None") and clear the format.
        el("div", { class: "field" }, el("span", {}, "Owned"), seg),
        el("div", { class: "field" }, el("span", {}, "Tags"), chips, tagInput, suggestions),
        el(
          "div",
          { class: "foot" },
          el("a", { href: `${baseUrl}/book/${encodeURIComponent(book.goodreads_id)}`, target: "_blank", rel: "noopener" }, "Open in Adso \u2197"),
          status,
        ),
      ],
    });
  }

  async function refresh() {
    const goodreadsId = goodreadsIdFromPath(location.pathname);
    if (!goodreadsId) {
      current = null;
      removeHost();
      return;
    }
    const res = await send({ type: "lookup", goodreadsId, isbns: pageIsbns() });
    if (goodreadsIdFromPath(location.pathname) !== goodreadsId) return; // navigated away meanwhile
    if (!res.ok) {
      current = null;
      return renderProblem(res);
    }
    if (!res.data.book) {
      current = null;
      return renderNotFound(res.baseUrl);
    }
    current = {
      goodreadsId,
      book: res.data.book,
      baseUrl: res.baseUrl,
      match: res.data.match,
      allTags: res.data.all_tags || [],
    };
    return renderBook();
  }

  // Goodreads changes pages without full reloads, so watch the path.
  function tick() {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      // Give the new page a moment to swap in its JSON-LD before reading ISBNs.
      setTimeout(refresh, 400);
    }
  }

  tick();
  setInterval(tick, 1000);

  // Pick up a token saved on the options page without a reload.
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.token || changes.baseUrl) refresh();
  });
})();

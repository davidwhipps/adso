"use strict";
// Adso's phone companion. Loads the saved library first, then checks for a
// newer one; all searching and filtering happens here, on the device.

const $ = (id) => document.getElementById(id);
const DATA_URL = "/m/library.json";
const PAGE = 60;
const RECENT_DAYS = 90; // same as the web UI's "Recently added"
const CHECK_EVERY = 5 * 60 * 1000;

const SHELVES = [
  ["to-read", "To read"], ["currently-reading", "Reading"], ["read", "Read"], ["did-not-finish", "Did not finish"],
];
const FORMAT_LABELS = { physical: "Physical", ebook: "Ebook", audiobook: "Audiobook" };
const FACETS = [
  ["genre", "Genre"], ["form", "Form"], ["tradition", "Tradition"], ["era", "Era"], ["theme", "Theme"], ["audience", "Audience"],
];
const SORTS = {
  title: "Title", author: "Author", added: "Recently added", rating: "My rating", year: "Year published", read: "Date read",
};

// Each group's options match with "or"; separate groups combine with "and".
const TESTS = {
  shelf: (b, v) => b.exclusive_shelf === v,
  copy: (b, v) => (v === "none" ? b.format !== "physical" : b.format === v),
  rating: (b, v) => (v === "unrated" ? !b.rating : b.rating === Number(v)),
  category: (b, v) => b._cats.has(Number(v)),
  tag: (b, v) => (b.tags || []).includes(v),
  author: (b, v) => b.author === v,
  series: (b, v) => !!b.series && b.series.name === v,
  more: (b, v) => ({
    recent: () => b._added >= recentCutoff,
    loaned: () => !!b.loaned_to,
    offgoodreads: () => !!b.off_goodreads && (b.exclusive_shelf === "read" || b.format === "physical"),
  })[v](),
};
const PRESETS = [
  ["To read", { shelf: ["to-read"] }],
  ["To read, on my shelf", { shelf: ["to-read"], copy: ["physical"] }],
  ["Read, own a copy", { shelf: ["read"], copy: ["physical"] }],
  ["Read, no physical copy", { shelf: ["read"], copy: ["none"] }],
  ["Reading", { shelf: ["currently-reading"] }],
  ["On my shelf", { copy: ["physical"] }],
  ["Five stars", { rating: ["5"] }],
];

let lib = { books: [], categories: [] };
let byId = new Map();
let catById = new Map();
let filters = {}; // group -> [values]; category groups are "category:<facet>"
let query = "";
let sort = pref("sort") in SORTS ? pref("sort") : "title";
let grid = pref("view") === "grid";
let shown = [];
let drawn = 0;
let recentCutoff = "";
let etag = "";
let lastCheck = 0;
let checking = false;
let connected = null; // null until the first check finishes
let coversLeft = 0;
const expanded = new Set();

function pref(key, value) {
  try {
    if (value === undefined) return localStorage.getItem("adso_m_" + key);
    localStorage.setItem("adso_m_" + key, value);
  } catch (e) { /* private browsing */ }
  return null;
}

// Builds elements; strings always become text, never HTML.
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false && c !== ""));
  return el;
}

const fold = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u2018\u2019']/g, "").toLowerCase();
const words = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const bare = (title) => fold(title).replace(/^(the|a|an) /, "");
const isoDay = (s) => String(s || "").slice(0, 10).replace(/\//g, "-");
const shortDate = (s) => { const [y, m, d] = isoDay(s).split("-"); return d ? `${d}/${m}/${y.slice(2)}` : s; };
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/* ------------------------------------------------------------------- data */

function useLibrary(data) {
  lib = data;
  catById = new Map(lib.categories.map((c) => [c.id, c]));
  byId = new Map();
  recentCutoff = new Date(Date.now() - RECENT_DAYS * 864e5).toISOString().slice(0, 10);
  for (const b of lib.books) {
    byId.set(b.goodreads_id, b);
    // A category filter includes everything beneath it.
    b._cats = new Set();
    for (let id of b.cats || []) {
      while (id && !b._cats.has(id)) { b._cats.add(id); id = (catById.get(id) || {}).parent; }
    }
    b._added = isoDay(b.date_added);
    b._title = bare(b.title);
    b._author = (words(b.author).pop() || "");
    b._year = b.original_publication_year || b.year_published || 0;
    b._text = " " + words([b.title, b.author, b.additional_authors, b.series && b.series.name, (b.tags || []).join(" "),
      b.isbn10, b.isbn13].filter(Boolean).join(" ")).join(" ");
  }
}

const canStore = "caches" in window; // needs HTTPS (or localhost)

async function loadSaved() {
  if (!canStore) return false;
  try {
    const hit = await (await caches.open("adso-data")).match(DATA_URL);
    if (!hit) return false;
    etag = hit.headers.get("etag") || "";
    useLibrary(await hit.json());
    return true;
  } catch (e) { return false; }
}

async function checkForUpdate() {
  if (checking) return;
  checking = true;
  drawSync();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const res = await fetch(DATA_URL, {
      cache: "no-store", signal: abort.signal, headers: etag ? { "If-None-Match": etag } : {},
    });
    if (res.status === 200) {
      const copy = res.clone();
      const data = await res.json();
      if (!Array.isArray(data.books)) throw new Error("unexpected response");
      etag = res.headers.get("etag") || "";
      useLibrary(data);
      if (canStore) await (await caches.open("adso-data")).put(DATA_URL, copy).catch(() => {});
      draw({ keepPlace: true });
    } else if (res.status !== 304) {
      throw new Error(`HTTP ${res.status}`);
    }
    connected = true;
    pref("synced", String(Date.now()));
  } catch (e) {
    connected = false;
  } finally {
    clearTimeout(timer);
    checking = false;
    lastCheck = Date.now();
    drawSync();
    if (!lib.books.length) draw();
  }
  if (connected) saveCovers();
}

const coverUrl = (b) => `/m/covers/${encodeURIComponent(b.goodreads_id)}?v=${b.cover}`;

// Fetch every cover once so they are all there offline.
async function saveCovers() {
  if (!canStore || coversLeft) return;
  try {
    const cache = await caches.open("adso-covers");
    const have = new Set((await cache.keys()).map((r) => new URL(r.url).pathname + new URL(r.url).search));
    const wanted = new Set(lib.books.filter((b) => b.cover).map(coverUrl));
    await Promise.all([...have].filter((u) => !wanted.has(u)).map((u) => cache.delete(u)));
    const queue = [...wanted].filter((u) => !have.has(u));
    coversLeft = queue.length;
    let failures = 0;
    const worker = async () => {
      while (queue.length && failures < 8) {
        const url = queue.shift();
        try {
          const res = await fetch(url);
          if (res.ok) await cache.put(url, res);
        } catch (e) { failures += 1; }
        coversLeft -= 1;
        if (coversLeft % 10 === 0) drawSync();
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  } catch (e) { /* out of space or storage unavailable; covers still load online */ }
  coversLeft = 0;
  drawSync();
}

function drawSync() {
  const at = Number(pref("synced"));
  let when = "";
  if (at) {
    const d = new Date(at);
    const today = d.toDateString() === new Date().toDateString();
    when = today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
  }
  let text;
  if (checking) text = lib.books.length ? "Checking for changes" : "Loading your library";
  else if (coversLeft) text = `Saving covers, ${coversLeft.toLocaleString()} left`;
  else if (connected) text = `Up to date, ${when}`;
  else text = when ? `Offline, saved ${when}` : "Not connected";
  $("sync").textContent = text;
}

/* -------------------------------------------------------------- filtering */

const testFor = (group) => TESTS[group.split(":")[0]];

function matches(b, tokens, skip) {
  for (const group in filters) {
    if (group === skip) continue;
    const test = testFor(group);
    if (!filters[group].some((v) => test(b, v))) return false;
  }
  return tokens.every((t) => b._text.includes(" " + t));
}

function results() {
  const tokens = words(query);
  const out = lib.books.filter((b) => matches(b, tokens));
  const desc = (key) => (a, b) => (b[key] > a[key] ? 1 : b[key] < a[key] ? -1 : 0);
  const title = (a, b) => a._title.localeCompare(b._title);
  const keys = {
    title,
    author: (a, b) => a._author.localeCompare(b._author),
    added: desc("_added"),
    rating: (a, b) => (b.rating || 0) - (a.rating || 0),
    year: desc("_year"),
    read: (a, b) => isoDay(b.date_read).localeCompare(isoDay(a.date_read)),
    series: (a, b) => (a.series.position ?? 1e9) - (b.series.position ?? 1e9),
  };
  const key = keys[filters.series ? "series" : sort];
  return out.sort((a, b) => key(a, b) || title(a, b));
}

function setFilters(next) {
  filters = {};
  for (const [group, values] of Object.entries(next)) if (values.length) filters[group] = values;
  draw();
}

function toggle(group, value) {
  const now = filters[group] || [];
  setFilters({ ...filters, [group]: now.includes(value) ? now.filter((v) => v !== value) : [...now, value] });
}

const sameFilters = (a, b) => {
  const flat = (f) => Object.entries(f).map(([g, v]) => g + "=" + [...v].sort().join()).sort().join("&");
  return flat(a) === flat(b);
};

function labelFor(group, value) {
  const kind = group.split(":")[0];
  if (kind === "category") return (catById.get(Number(value)) || { label: "Category" }).label;
  if (kind === "tag") return "#" + value;
  const option = (optionsFor()[kind] || []).find(([v]) => v === value);
  return option ? option[1] : value;
}

function optionsFor() {
  return {
    shelf: SHELVES,
    copy: [...Object.entries(FORMAT_LABELS), ["none", "No physical copy"]],
    rating: [["5", "5 stars"], ["4", "4 stars"], ["3", "3 stars"], ["2", "2 stars"], ["1", "1 star"], ["unrated", "Unrated"]],
    more: [["recent", "Recently added"], ["loaned", "Loaned out"], ["offgoodreads", "Not on Goodreads"]],
  };
}

/* ---------------------------------------------------------------- drawing */

function coverEl(b) {
  const el = h("div", { class: "cover" }, b.title);
  if (b.cover) {
    const img = h("img", { src: coverUrl(b), alt: "", loading: "lazy", decoding: "async" });
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}

const stars = (n) => h("span", { class: "stars", role: "img", "aria-label": `${n} out of 5 stars` }, "★".repeat(n));
const shelfLabel = (b) => (SHELVES.find(([k]) => k === b.exclusive_shelf) || [])[1] || b.exclusive_shelf || "No shelf";

function rowEl(b) {
  const open = () => openBook(b.goodreads_id);
  if (grid) return h("button", { type: "button", "aria-label": `${b.title}, ${b.author || ""}`, onclick: open }, coverEl(b));
  return h("button", { type: "button", class: "row", onclick: open },
    coverEl(b),
    h("div", { class: "body" },
      h("div", { class: "t" }, b.title),
      h("div", { class: "a" }, b.author),
      h("div", { class: "m" },
        h("span", {}, shelfLabel(b)),
        b.format && h("span", { class: "own" }, FORMAT_LABELS[b.format] || b.format),
        b.loaned_to && h("span", {}, `Lent to ${b.loaned_to}`),
        b.rating && stars(b.rating))));
}

function drawMore() {
  const next = shown.slice(drawn, drawn + PAGE);
  drawn += next.length;
  $("list").append(...next.map(rowEl));
}

function draw({ keepPlace = false } = {}) {
  shown = results();
  const count = Object.values(filters).reduce((n, v) => n + v.length, 0);
  $("filterCount").hidden = !count;
  $("filterCount").textContent = count;
  $("openFilters").setAttribute("aria-label", count ? `Filters, ${count} on` : "Filters");
  $("count").textContent = lib.books.length ? plural(shown.length, "book", "books") : "";
  $("viewToggle").textContent = grid ? "Show as list" : "Show covers";
  $("viewToggle").hidden = !shown.length;

  const tokens = words(query);
  const presetScroll = $("presets").scrollLeft;
  $("presets").replaceChildren(...PRESETS.map(([label, preset]) => {
    const on = sameFilters(filters, preset);
    const n = lib.books.filter((b) => tokens.every((t) => b._text.includes(" " + t))
      && Object.entries(preset).every(([g, vs]) => vs.some((v) => testFor(g)(b, v)))).length;
    return h("button", { type: "button", class: "pill" + (n ? "" : " zero"), "aria-pressed": String(on), onclick: () => { setFilters(on ? {} : preset); scrollTo(0, 0); } },
      label, h("span", { class: "n" }, n.toLocaleString()));
  }));
  $("presets").scrollLeft = presetScroll;

  // A quick filter already says what it is; chips are for everything else.
  const preset = PRESETS.some(([, p]) => sameFilters(filters, p));
  $("chips").replaceChildren(...(preset ? [] : Object.entries(filters).flatMap(([group, values]) => values.map((v) => {
    const label = labelFor(group, v);
    return h("button", { type: "button", class: "chip", "aria-label": `Remove filter ${label}`, onclick: () => toggle(group, v) }, `${label}  ×`);
  }))));

  const list = $("list");
  list.className = grid ? "grid" : "";
  const want = keepPlace ? Math.max(drawn, PAGE) : PAGE;
  drawn = 0;
  list.replaceChildren();
  if (shown.length) while (drawn < Math.min(want, shown.length)) drawMore();
  else list.append(emptyEl());
  if (!$("filters").hidden) drawFilters();
}

function emptyEl() {
  if (!lib.books.length) {
    if (connected === false) {
      return h("div", { class: "empty" }, h("h2", {}, "Can't reach your library yet"),
        h("p", {}, "Open Adso once while your computer is on and connected. After that it works offline."),
        h("button", { type: "button", class: "btn", onclick: checkForUpdate }, "Try again"));
    }
    return h("div", { class: "empty" }, connected ? h("h2", {}, "Your catalogue is empty") : "", connected ? "Import your books in Adso on your computer." : "");
  }
  const elsewhere = Object.keys(filters).length && query
    ? lib.books.filter((b) => words(query).every((t) => b._text.includes(" " + t))).length : 0;
  return h("div", { class: "empty" },
    h("h2", {}, query ? `No match for “${query.trim()}”` : "No books match these filters"),
    elsewhere ? h("p", {}, `${plural(elsewhere, "book matches", "books match")} in the rest of your library.`) : "",
    Object.keys(filters).length
      ? h("button", { type: "button", class: "btn", onclick: () => setFilters({}) }, elsewhere ? "Search everything" : "Clear filters") : "");
}

function drawFilters() {
  const sheet = $("filters");
  const old = sheet.querySelector(".scroll");
  const top = old ? old.scrollTop : 0;
  const tokens = words(query);

  const group = (title, key, options, { all = false, cap = 0 } = {}) => {
    const active = filters[key] || [];
    const test = testFor(key);
    const pool = lib.books.filter((b) => matches(b, tokens, key));
    let rows = options.map(([v, label]) => [v, label, pool.filter((b) => test(b, v)).length, active.includes(v)]);
    if (!all) rows = rows.filter(([, , n, on]) => n || on);
    if (!rows.length) return "";
    const cut = cap > 0 && rows.length > cap + 3 && !expanded.has(key);
    const visible = cut ? rows.filter(([, , , on], i) => i < cap || on) : rows;
    return h("div", { class: "group", role: "group", "aria-label": title }, h("h3", {}, title),
      h("div", { class: "opts" }, visible.map(([v, label, n, on]) =>
        h("button", { type: "button", class: "pill" + (n ? "" : " zero"), "aria-pressed": String(on), onclick: () => toggle(key, v) },
          label, h("span", { class: "n" }, n.toLocaleString())))),
      cut && h("button", { type: "button", class: "text", onclick: () => { expanded.add(key); drawFilters(); } }, `Show all ${rows.length}`));
  };

  const fixed = optionsFor();
  const tagTotals = new Map();
  for (const b of lib.books) for (const t of b.tags || []) tagTotals.set(t, (tagTotals.get(t) || 0) + 1);
  const tags = [...tagTotals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => [t, "#" + t]);

  sheet.replaceChildren(
    h("div", { class: "sheethead" },
      h("button", { type: "button", class: "text", onclick: () => setFilters({}) }, "Clear"),
      h("h2", {}, "Filters"),
      h("button", { type: "button", class: "text", onclick: closeSheet }, "Done")),
    h("div", { class: "scroll" },
      group("Shelf", "shelf", fixed.shelf, { all: true }),
      group("My copy", "copy", fixed.copy, { all: true }),
      group("My rating", "rating", fixed.rating),
      FACETS.map(([facet, title]) => group(title, "category:" + facet,
        lib.categories.filter((c) => c.facet === facet).map((c) => [String(c.id), c.label]), { cap: 14 })),
      group("Tags", "tag", tags, { cap: 14 }),
      group("More", "more", fixed.more),
      h("div", { class: "group", role: "group", "aria-label": "Sort by" }, h("h3", {}, "Sort by"),
        h("div", { class: "opts" }, Object.entries(SORTS).map(([key, label]) =>
          h("button", { type: "button", class: "pill", "aria-pressed": String(sort === key), onclick: () => { sort = key; pref("sort", key); draw(); } }, label))))),
    h("div", { class: "sheetfoot" },
      h("button", { type: "button", class: "btn", onclick: closeSheet }, shown.length ? `Show ${plural(shown.length, "book", "books")}` : "No books match")));
  sheet.querySelector(".scroll").scrollTop = top;
}

function drawBook(b) {
  const jump = (next) => () => { query = ""; $("q").value = ""; setFilters(next); closeSheet(); scrollTo(0, 0); };
  const facetOf = (id) => catById.get(id);
  const cats = (b.cats || []).map(facetOf).filter(Boolean);
  const pos = b.series && b.series.position;
  const fact = (label, value) => (value ? [h("dt", {}, label), h("dd", {}, value)] : []);
  const last = b.loaned_to ? ["Lent to", b.loaned_to]
    : b.date_read ? ["Finished", shortDate(b.date_read)] : ["Added", b.date_added ? shortDate(b.date_added) : "No date"];
  const prose = (title, text) => (text ? h("div", { class: "prose" }, h("h3", {}, title), h("p", {}, plainText(text))) : "");
  $("book").replaceChildren(
    h("div", { class: "sheethead" }, h("button", { type: "button", class: "text", onclick: closeSheet }, "‹ Back")),
    h("div", { class: "scroll" },
      h("div", { class: "hero" }, coverEl(b), h("div", { class: "body" },
        h("h1", {}, b.title),
        b.author && h("button", { type: "button", class: "link by", onclick: jump({ author: [b.author] }) }, b.author),
        b.series && h("div", {}, h("button", { type: "button", class: "link", onclick: jump({ series: [b.series.name] }) },
          b.series.name + (pos !== null && pos !== undefined ? ` #${pos}` : ""))))),
      h("dl", { class: "answer" },
        h("div", {}, h("dt", {}, "Shelf"), h("dd", {}, shelfLabel(b))),
        h("div", {}, h("dt", {}, "My copy"), h("dd", {}, FORMAT_LABELS[b.format] || b.format || "None")),
        h("div", {}, h("dt", {}, "My rating"), h("dd", {}, b.rating ? stars(b.rating) : "Unrated")),
        h("div", {}, h("dt", {}, last[0]), h("dd", {}, last[1]))),
      cats.length || (b.tags || []).length ? h("div", { class: "group" }, h("h3", {}, "Categories and tags"), h("div", { class: "opts" },
        cats.map((c) => h("button", { type: "button", class: "pill", onclick: jump({ ["category:" + c.facet]: [String(c.id)] }) }, c.label)),
        (b.tags || []).map((t) => h("button", { type: "button", class: "pill", onclick: jump({ tag: [t] }) }, "#" + t)))) : "",
      prose("My notes", b.local_notes),
      prose("My review", b.my_review),
      prose("About this book", b.description),
      h("dl", { class: "facts" },
        fact("Published", b._year ? String(b._year) : ""), fact("Pages", b.number_of_pages && String(b.number_of_pages)),
        fact("Goodreads", b.average_rating && `${b.average_rating} average`), fact("With", b.additional_authors),
        fact("Added", b.date_added && shortDate(b.date_added)), fact("ISBN", b.isbn13 || b.isbn10))));
}

// Goodreads reviews carry simple markup such as <br/>.
function plainText(html) {
  if (!/[<&]/.test(html)) return html;
  const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, "\n"), "text/html");
  return doc.body.textContent.trim();
}

/* ----------------------------------------------------------------- sheets */
// Sheets are history entries, so the edge swipe and Back close them.

let opener = null;

function showSheet(state) {
  const id = state && state.sheet;
  const wasOpen = !$("filters").hidden || !$("book").hidden;
  if (id === "filters") drawFilters();
  if (id === "book") {
    const b = byId.get(state.book);
    if (!b) return;
    drawBook(b);
  }
  for (const name of ["filters", "book"]) $(name).hidden = name !== id;
  $("app").inert = !!id;
  document.body.classList.toggle("locked", !!id);
  if (id) $(id).querySelector("button").focus({ preventScroll: true });
  else if (wasOpen && opener && opener.isConnected) opener.focus({ preventScroll: true });
}

function openSheet(state) {
  opener = document.activeElement;
  history.pushState(state, "");
  showSheet(state);
}
const openBook = (id) => openSheet({ sheet: "book", book: id });
const closeSheet = () => history.back();

/* ------------------------------------------------------------------ start */

$("q").addEventListener("input", (e) => { query = e.target.value; draw(); scrollTo(0, 0); });
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
$("openFilters").addEventListener("click", () => openSheet({ sheet: "filters" }));
$("viewToggle").addEventListener("click", () => { grid = !grid; pref("view", grid ? "grid" : "list"); draw(); });
$("sync").addEventListener("click", checkForUpdate);
addEventListener("popstate", (e) => showSheet(e.state));
addEventListener("keydown", (e) => { if (e.key === "Escape" && history.state && history.state.sheet) closeSheet(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastCheck > CHECK_EVERY) checkForUpdate();
});
new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && drawn < shown.length) drawMore();
}, { rootMargin: "1200px" }).observe($("more"));

(async () => {
  history.replaceState(null, "");
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/m/sw.js", { scope: "/m/" }).catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (await loadSaved()) draw();
  await checkForUpdate();
})();

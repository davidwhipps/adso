// Talks to the local Adso server on the content script's behalf. Requests are
// made here rather than from the Goodreads page because the extension's host
// permission lets the worker reach localhost; the page itself can't.

const DEFAULTS = { baseUrl: "http://127.0.0.1:8420", token: "" };

async function settings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { baseUrl: stored.baseUrl.replace(/\/+$/, ""), token: stored.token.trim() };
}

async function call(path, { method = "GET", body } = {}) {
  const { baseUrl, token } = await settings();
  if (!token) return { ok: false, reason: "setup" };
  let resp;
  try {
    resp = await fetch(baseUrl + path, {
      method,
      headers: { "X-Adso-Token": token, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    return { ok: false, reason: "offline", baseUrl };
  }
  let data = null;
  try {
    data = await resp.json();
  } catch (err) {
    // Non-JSON error page; fall through with data = null.
  }
  if (resp.status === 401) return { ok: false, reason: "token" };
  if (!resp.ok) return { ok: false, reason: "error", detail: data?.detail || `HTTP ${resp.status}` };
  return { ok: true, data, baseUrl };
}

async function handle(msg) {
  switch (msg.type) {
    case "lookup": {
      const params = new URLSearchParams();
      if (msg.goodreadsId) params.set("goodreads_id", msg.goodreadsId);
      for (const isbn of msg.isbns || []) params.append("isbn", isbn);
      return call(`/api/extension/lookup?${params}`);
    }
    case "update":
      return call(`/api/extension/books/${encodeURIComponent(msg.goodreadsId)}`, {
        method: "PATCH",
        body: msg.fields,
      });
    case "ping":
      return call("/api/extension/ping");
    case "openOptions":
      chrome.runtime.openOptionsPage();
      return { ok: true };
    default:
      return { ok: false, reason: "error", detail: `Unknown message ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg).then(sendResponse);
  return true; // keep the channel open for the async reply
});

// Exposed for the local test harness.
globalThis.adsoHandle = handle;

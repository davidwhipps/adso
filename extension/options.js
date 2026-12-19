const DEFAULTS = { baseUrl: "http://127.0.0.1:8420", token: "" };
const $ = (id) => document.getElementById(id);

function show(text, good) {
  $("status").textContent = text;
  $("status").className = good ? "good" : "bad";
}

async function load() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  $("baseUrl").value = stored.baseUrl;
  $("token").value = stored.token;
}

async function save() {
  const baseUrl = ($("baseUrl").value.trim() || DEFAULTS.baseUrl).replace(/\/+$/, "");
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(baseUrl)) {
    show("The address must be http://127.0.0.1 or http://localhost (with a port).", false);
    return false;
  }
  // Tokens never contain whitespace, so drop any a paste brought along.
  const token = $("token").value.replace(/\s+/g, "");
  $("token").value = token;
  await chrome.storage.local.set({ baseUrl, token });
  return true;
}

$("save").addEventListener("click", async () => {
  if (await save()) show("Saved.", true);
});

$("test").addEventListener("click", async () => {
  if (!(await save())) return;
  show("Checking…", true);
  const res = await chrome.runtime.sendMessage({ type: "ping" });
  if (res.ok) show("Connected to Adso.", true);
  else if (res.reason === "setup") show("Paste a token first.", false);
  else if (res.reason === "token") show("Adso rejected the token. Check it matches what adso extension token prints for the database this server uses.", false);
  else if (res.reason === "offline") show("Can't reach Adso. Is it running at that address?", false);
  else show(res.detail || "Something went wrong.", false);
});

load();

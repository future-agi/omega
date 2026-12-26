/**
 * The parts of the `omega web` page that keep a person in their conversation: the key, the address, and the conversation
 * as the server tells it (web-conversations.ts). web-command.ts puts them into the page; the scripts stand in its one
 * `<script>`.
 *
 * The key stands in the browser's storage for exactly this address and port, so a reload, a closed tab and a restarted
 * browser stay signed in while it holds. A cookie would go to every other server on 127.0.0.1. Whatever could run a
 * script on this page could read the key, so nothing here, and nothing a model wrote, is ever put into the page other
 * than as text (`textContent`); the page's Content-Security-Policy refuses every script but this one.
 */
import { SAME_ANSWER_LINE } from "./chat/refused-answer.js";
import { WEB_PAGE_PICTURE } from "./web-page-picture.js";

/** Stands at the start of the page's script. */
const KEY_SCRIPT = String.raw`
  const SESSION_HEADER = "x-omega-web-session";
  const KEY_STORE = "omega-web-key", BEFORE_STORE = "omega-web-key-before", LAST_STORE = "omega-web-conversation";
  const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,80}$/;
  // A private window, or a browser that blocks storage: then the page works until it is reloaded.
  function stored(name) { try { return localStorage.getItem(name) || ""; } catch (e) { return ""; } }
  function store(name, value) { try { if (value) localStorage.setItem(name, value); else localStorage.removeItem(name); } catch (e) {} }
  let sessionToken = "", keyBefore = stored(BEFORE_STORE), sessionId = "", whyLocked = "";
  (function readAddress() {
    const hash = window.location.hash || "";
    const key = /(?:^#|&)s=([^&]+)/.exec(hash);
    if (key) {
      try { sessionToken = decodeURIComponent(key[1]); } catch (e) { sessionToken = key[1]; }
      keyBefore = stored(KEY_STORE) || keyBefore;
      store(BEFORE_STORE, keyBefore); store(KEY_STORE, sessionToken);
    } else sessionToken = stored(KEY_STORE);
    if (hash === "#used") whyLocked = "This address does not work any more: an address works once, for 10 minutes, and a newer one replaces it.";
    sessionId = conversationIn(hash) || conversationIn("#c=" + stored(LAST_STORE).split("|")[0]) || newConversationId();
    showAddress(false);
  })();
  function conversationIn(hash) { const id = /(?:^#|&)c=([^&]+)/.exec(hash); return id && CONVERSATION_ID.test(id[1]) ? id[1] : ""; }
  function newConversationId() {
    // getRandomValues works on plain-http LAN pages; randomUUID is secure-context-only.
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return "web-" + Array.from(bytes, function(byte) { return byte.toString(16).padStart(2, "0"); }).join("");
  }
  // The number stands after the #, which a browser never sends. It opens nothing without the key.
  function showAddress(isNew) {
    const to = window.location.pathname + window.location.search + "#c=" + sessionId;
    try { if (isNew) window.history.pushState(null, "", to); else window.history.replaceState(null, "", to); } catch (e) {}
  }
  function setLocked(isLocked, isOpenedElsewhere) {
    document.getElementById("locked-title").textContent = isOpenedElsewhere ? "This page was opened somewhere else." : "You are not signed in here.";
    document.getElementById("locked-why").textContent = isOpenedElsewhere ? "Your conversation is still here: press Enter in the terminal for a new address."
      : whyLocked || "This page has no key for omega web, or its key has ended. A key holds for 8 hours, and no longer than omega web runs.";
    document.getElementById("locked-how").hidden = Boolean(isOpenedElsewhere);
    document.getElementById("locked").hidden = !isLocked;
    ["log", "f", "chat-bar"].forEach(function(id) { document.getElementById(id).hidden = isLocked; });
  }
  function ask(path, init) {
    const opts = Object.assign({}, init || {});
    const hdrs = Object.assign({}, opts.headers || {});
    if (sessionToken) hdrs[SESSION_HEADER] = sessionToken;
    // The key this browser had before: with it, the views show its own runs again after a new address.
    if (keyBefore && keyBefore !== sessionToken) hdrs["x-omega-web-before"] = keyBefore;
    opts.headers = hdrs;
    opts.credentials = "omit";
    return fetch(path, opts);
  }
  async function apiFetch(path, init) {
    const resp = await ask(path, init);
    if (resp.status !== 401) return resp;
    // Another tab may have opened a newer address since; or the address held a dead key, and the one before still holds.
    for (const other of [stored(KEY_STORE), keyBefore]) {
      if (!other || other === sessionToken) continue;
      const dead = sessionToken; sessionToken = other;
      const again = await ask(path, init);
      if (again.status !== 401) { if ([dead, ""].includes(stored(KEY_STORE))) store(KEY_STORE, other); return again; }
    }
    if (stored(KEY_STORE) === sessionToken) { store(KEY_STORE, ""); store(BEFORE_STORE, sessionToken); }
    const told = await resp.clone().json().catch(function() { return {}; });
    setLocked(true, told.endedBy === "another login");
    return resp;
  }
`;

/** Stands where the page's `add`, `log`, `form`, `input`, `send`, `attach`, `notify` and `textElement` are there. */
const CONVERSATION_SCRIPT = String.raw`
  const stopButton = document.getElementById("stop");
  const away = document.getElementById("away");
  let turnViews = [], told = [], following = null, askedHere = -1;
  function isRunning() { const last = turnViews[turnViews.length - 1]; return Boolean(last) && last.state === "running"; }
  function showRunning(running) { stopButton.hidden = !running; send.disabled = running; }
  // Whoever reads further up stays there; at the end, the page goes on with the text.
  function keepPlace(draw) {
    const top = log.scrollTop, isAtEnd = !(log.scrollHeight - top - log.clientHeight > 60);
    draw();
    log.scrollTop = isAtEnd ? log.scrollHeight : top;
  }
  function drawTurn(at, turn) {
    let view = turnViews[at];
    if (!view) {
      add("you", turn.you + (turn.hasImage ? "  🖼" : ""));
      earlierOf(turn).forEach(function(refused) { add("omega", refused.answer).parentElement.appendChild(textElement("div", "meta note", refused.note)); });
      const answer = add("omega", "");
      const notes = textElement("div", "notes", ""), parts = answer.parentElement.children;
      view = turnViews[at] = { answer: answer, copy: parts[parts.length - 1], notes: notes, text: "", state: "", earlier: earlierOf(turn).length };
      answer.parentElement.appendChild(notes);
    }
    const wasRunning = view.state === "running";
    view.state = turn.state; view.text = turn.answer; view.isChecking = Boolean(turn.isChecking);
    showAnswer(view);
    // The same words stand right above, whole: they are not drawn a second time.
    const isSame = turn.state === "done" && turn.answer.trim() !== "" && (earlierOf(turn).slice(-1)[0] || { answer: "" }).answer.trim() === turn.answer.trim();
    if (isSame) view.answer.hidden = view.copy.hidden = true;
    view.notes.replaceChildren.apply(view.notes, (isSame ? ["${SAME_ANSWER_LINE}"] : []).concat(turn.notes).map(function(note) { return textElement("div", "meta note", note); })
      .concat(turn.meta ? [textElement("div", "meta", "· " + turn.meta)] : []));
    if (wasRunning && turn.state === "done" && at === askedHere) finished(turn.answer);
  }
  // The finished answers before the last one that a check refused.
  function earlierOf(turn) { return turn.earlier || []; }
  function showAnswer(view) {
    const isWaiting = !view.text && view.state === "running";
    view.answer.textContent = webDisplayText(!isWaiting ? view.text : view.isChecking ? "Checking the answer…" : "…");
    view.answer.hidden = !view.text && !isWaiting; view.copy.hidden = !view.text;
  }
  function finished(text) {
    if (typeof Notification === "undefined") return;
    if (Notification.permission === "default") Notification.requestPermission().then(function(permission) { if (permission === "granted") notify("Omega finished", text); }).catch(function() {});
    else notify("Omega finished", text);
  }
  function drawAll(turns) {
    const hadTurns = stored(LAST_STORE) === sessionId + "|1";
    log.replaceChildren(); turnViews = []; told = turns;
    turns.forEach(function(turn, at) { drawTurn(at, turn); });
    if (!turns.length && hadTurns) log.appendChild(textElement("div", "meta note", "The conversation that stood here is gone: omega web keeps conversations only while it runs. A new one starts here."));
  }
  function take(event) {
    keepPlace(function() {
      if (event.turns) drawAll(event.turns);
      else if (event.turn) {
        told[event.at] = event.turn;
        // A refused answer stands above the one that is written now, so the page is drawn anew.
        if (turnViews[event.at] && turnViews[event.at].earlier !== earlierOf(event.turn).length) drawAll(told); else drawTurn(event.at, event.turn);
      }
      else if (typeof event.delta === "string" && turnViews[event.at]) { const view = turnViews[event.at]; view.text += event.delta; told[event.at].answer = view.text; showAnswer(view); }
    });
    showRunning(isRunning());
    if (turnViews.length) store(LAST_STORE, sessionId + "|1");
    restInBackground();
  }
  // A browser opens only a few connections to one server. A tab nobody looks at lets its own go once no answer runs in it.
  function restInBackground() { if (document.hidden && following && !isRunning()) { following.abort(); following = null; } }
  document.addEventListener("visibilitychange", function() { if (document.hidden) restInBackground(); else if (!following) follow(); });
  // Follows the conversation: first everything so far, then what comes. A lost connection starts over, so nothing is missed.
  async function follow() {
    if (following) following.abort();
    const mine = following = new AbortController();
    let wait = 500;
    while (!mine.signal.aborted) {
      try {
        const resp = await apiFetch("/api/conversation?id=" + encodeURIComponent(sessionId), { signal: mine.signal });
        if (resp.status === 401) return;
        if (!resp.ok || !resp.body) throw new Error(String(resp.status));
        setLocked(false); away.hidden = true; wait = 500;
        const reader = resp.body.getReader(); const decoder = new TextDecoder(); let text = "";
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          text += decoder.decode(part.value, { stream: true });
          let end;
          while ((end = text.indexOf("\n\n")) >= 0) {
            const line = text.slice(0, end).split("\n").find(function(l) { return l.indexOf("data: ") === 0; });
            text = text.slice(end + 2);
            if (line && !mine.signal.aborted) take(JSON.parse(line.slice(6)));
          }
        }
      } catch (e) { /* tried again below */ }
      if (mine.signal.aborted) return;
      away.hidden = false; showRunning(false);
      await new Promise(function(done) { setTimeout(done, wait); });
      wait = Math.min(wait * 2, 5000);
    }
  }
  function openConversation(id, isNew) {
    sessionId = id; askedHere = -1; turnViews = []; told = []; log.replaceChildren(); showRunning(false);
    store(LAST_STORE, sessionId + "|0"); showAddress(isNew);
    show("chat"); follow(); input.focus();
  }
  document.getElementById("new-chat").addEventListener("click", function() { openConversation(newConversationId(), true); });
  // Another conversation in the address, by hand or with the Back button.
  function readNewAddress() {
    const hash = window.location.hash || "", id = conversationIn(hash);
    if (/(?:^#|&)s=/.test(hash)) window.location.reload(); // a new address opened in this very tab
    else if (id && id !== sessionId) openConversation(id, false);
    else if (!id) showAddress(false);
  }
  window.addEventListener("hashchange", readNewAddress);
  window.addEventListener("popstate", readNewAddress);
  // Another tab got a newer key: this one goes on with it, or with its own when that one is dead.
  window.addEventListener("storage", function(e) { if (e.key === KEY_STORE && e.newValue && e.newValue !== sessionToken) { keyBefore = sessionToken; sessionToken = e.newValue; follow(); } });
  function postJson(path, body) { return apiFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
  stopButton.addEventListener("click", function() { postJson("/api/conversation/stop", { id: sessionId }).catch(function() {}); });
  form.addEventListener("submit", async function(e) {
    e.preventDefault();
    // Enter came before the picture was ready. When it cannot be sent, the page says so and the message stays.
    if (preparing && !(await preparing)) return;
    const message = input.value.trim();
    if (!message && pendingImage) sayBelow("Write a question to your picture, then send it.");
    if (!message || send.disabled) return;
    const image = pendingImage, from = sessionId;
    input.value = ""; setPicture(""); send.disabled = true;
    askedHere = turnViews.length;
    let problem = "";
    try {
      const resp = await postJson("/api/conversation", { id: from, message: message, image: image });
      const data = await resp.json().catch(function() { return {}; });
      if (resp.status !== 202) problem = String(data.reason || data.error || resp.status);
    } catch (err) { problem = "omega web does not answer."; }
    if (problem && from === sessionId) {
      // Nothing is lost: the message stands in the box again, and its picture too.
      if (!input.value) input.value = message;
      if (image && !pendingImage && !preparing) setPicture(image);
      send.disabled = isRunning();
      sayBelow("Not sent: " + problem);
    } else if (!problem) log.scrollTop = log.scrollHeight;
    input.focus();
  });
  follow();
`;

/** What stands instead of the conversation while the page has no key that holds, and how to get in again without a restart. */
const LOCKED = `
  <div id="locked" class="locked" role="alert" hidden>
    <strong id="locked-title"></strong> <span id="locked-why"></span>
    <p id="locked-how">In the terminal where <code>omega web</code> runs, press Enter. It prints a new address: open that one in this browser. Your conversation is still there while <code>omega web</code> runs.</p>
  </div>`;

const BAR = `
  <div class="chat-bar" id="chat-bar"><span class="meta" id="away" role="status" hidden>omega web does not answer. Trying again… If it was stopped, start it again and open the address it prints.</span><button class="copy" id="new-chat" type="button">New conversation</button></div>`;

const STYLE = `
  [hidden] { display: none !important; }
  .locked { width: 100%; max-width: var(--max); margin: 24px auto auto; padding: 16px 18px; border: 1px solid var(--line-2); border-radius: var(--radius); background: var(--panel); }
  .locked p { margin: 10px 0 0; } .locked code { background: rgba(255,255,255,.07); padding: 1px 5px; border-radius: 5px; font-size: 13px; }
  .chat-bar { flex: none; width: 100%; max-width: calc(var(--max) + 40px); margin: 0 auto; padding: 0 20px; display: flex; align-items: center; justify-content: flex-end; gap: 12px; }
  .chat-bar .meta { margin: 0 auto 0 0; } #log.hide ~ .chat-bar { display: none; }
  .notes { max-width: 88%; } .note { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; } .bubble { overflow-wrap: anywhere; }
  #stop { background: transparent; color: var(--fg); border: 1px solid var(--line-2); }
`;

export const WEB_PAGE_CONVERSATION = Object.freeze({
  style: STYLE,
  locked: LOCKED,
  bar: BAR,
  keyScript: KEY_SCRIPT,
  script: CONVERSATION_SCRIPT + WEB_PAGE_PICTURE,
});

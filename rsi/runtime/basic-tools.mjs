// basic-tools.mjs — the UNIVERSAL capability toolset for every Omega agent, delivered WITHOUT inflating context.
//
// Owner asks (this session):
//  1. Every agent must have the basic tools (file read/write/run, web, vision, browser) — they were fragmented.
//  2. Don't inflate context: lean always-on CORE + the rest reachable via search_tools→use_tool (load on use).
//  3. A STRONG headless browser: open any site, screenshot (headless), scroll, click, type.
//  4. Full open web access (no answer-domain block) — max capability.
//
// Two exports:
//  - coreBasicTools(ctx)    → run_bash + web_search. Always-on (direct in the prompt). The "act + look up" minimum.
//  - libraryBasicTools(ctx) → read_file, write_file, list_dir, web_fetch, see_image_url, browse_page, browser.
//    Registered in the SEARCHABLE library (search_tools/use_tool) — schema enters context only when searched.
//
// Both dedupe AFTER the adapter's benchTools in omega-org, so a richer adapter version wins.
// Host-exec tools (run_bash/read_file/write_file/list_dir) are gated off for the container benches tb2/swe,
// which operate inside a Docker container / repo and use the adapter's terminal_exec/write_file/make_patch.

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { hostPythonEnv, hostPythonPrelude, resolveOmegaPython } from "../components/python-runtime.mjs";
import { editFileFlow, undoLastEdit, renderNumberedSlice } from "../components/file-editor.mjs";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";

const VMODEL = "gemini-3.5-flash";
const PW_ROOT = resolveRuntimeLayout().playwrightRoot;
const DESTRUCTIVE = /\brm\s+-rf\s+[\/~]|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{|\bshutdown\b|\breboot\b|>\s*\/dev\/sd|\bchmod\s+-R\s+777\s+\//;
const MEDIA = ["png","jpg","jpeg","gif","webp","bmp","tiff","mp3","wav","m4a","flac","mp4","mov","avi"];
// Host shell/file access is a privileged operator capability. Benchmark adapters
// provide container-scoped execution for TB2/SWE; every other lane must opt in.
const HOST_EXEC = (bench, env = process.env) => env.OMEGA_ALLOW_HOST_EXEC === "1" && bench !== "tb2" && bench !== "swe";

// Gemini vision over base64 (Vertex global openapi) — powers see_image_url + the browser screenshot.
function makeVis(getTok, env = process.env) {
  return async function visB64(b64, mt, focus) {
    if (typeof getTok !== "function") return "[vision unavailable: no token source]";
    const project = String(env.OMEGA_VERTEX_PROJECT || env.GOOGLE_CLOUD_PROJECT || "").trim();
    if (!project) return "[vision unavailable: set OMEGA_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT]";
    try {
      const tk = await getTok();
      const r = await fetch(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/endpoints/openapi/chat/completions`, {
        method: "POST", headers: { Authorization: "Bearer " + tk, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "google/" + VMODEL, messages: [{ role: "user", content: [{ type: "text", text: String(focus || "describe") }, { type: "image_url", image_url: { url: `data:${mt};base64,${b64}` } }] }] }),
      });
      const j = await r.json();
      return (((j.choices || [])[0] || {}).message || {}).content || "[no vision result]";
    } catch (e) { return "[vision error: " + String((e && e.message) || e).slice(0, 120) + "]"; }
  };
}

// ── CORE: always-on, direct in the prompt. The minimal "act + look up" set. ──────────────────────────────
export function coreBasicTools({ tool, ENV = {}, bench = "" } = {}) {
  if (typeof tool !== "function") return [];
  const out = [];
  const runtimeEnv = { ...process.env, ...ENV };
  const coreRoot = resolveRuntimeLayout({ env: runtimeEnv }).workspaceRoot;
  const omegaPython = resolveOmegaPython({ env: runtimeEnv, coreRoot });
  const toolCwd = runtimeEnv.OMEGA_TOOL_CWD || process.cwd();
  try { mkdirSync(toolCwd, { recursive: true }); } catch {}
  const bashEnv = hostPythonEnv({ env: { ...runtimeEnv, OMEGA_TOOL_CWD: toolCwd, PWD: toolCwd }, python: omegaPython });
  const bashPrelude = hostPythonPrelude(omegaPython);
  out.push(tool({ name: "web_search", description: "Web search (Brave). Returns title/url/description for the top results. Find pages, docs, data sources.", inputSchema: { query: "string" }, execute: async ({ query }) => {
    const key = ENV.BRAVE_SEARCH_API_KEY || process.env.BRAVE_SEARCH_API_KEY;
    if (!key) return { error: "no BRAVE_SEARCH_API_KEY", results: [] };
    try { const r = await fetch("https://api.search.brave.com/res/v1/web/search?q=" + encodeURIComponent(String(query || "")) + "&count=8", { headers: { "X-Subscription-Token": key, Accept: "application/json" } }); const j = await r.json(); return { results: (((j || {}).web || {}).results || []).map((x) => ({ title: x.title, url: x.url, description: x.description })) }; }
    catch (e) { return { error: String((e && e.message) || e).slice(0, 200), results: [] }; }
  } }));
  if (HOST_EXEC(bench, runtimeEnv)) {
    out.push(tool({ name: "run_bash", description: "Run a privileged host bash command (HAS network + full CLI: curl, wget, jq, ffmpeg, git, unzip, ...). Downloads/FTP, APIs, file operations, and arbitrary CLI tools are available. Returns stdout+stderr, 90s limit. For FILE EDITS prefer edit_file (anchored, verified, undoable) over sed/heredocs.", inputSchema: { command: "string" }, execute: async ({ command }) => {
      const cmd = String(command || "").trim();
      if (!cmd) return { error: "empty command" };
      if (DESTRUCTIVE.test(cmd)) return { error: "blocked: destructive command" };
      try { return { stdout: String(execSync(bashPrelude + "\n" + cmd, { timeout: 90000, maxBuffer: 5e6, encoding: "utf8", shell: "/bin/bash", env: bashEnv, cwd: toolCwd })).slice(0, 7000) }; }
      catch (e) { return { error: String((e && (e.stderr || e.message)) || e).slice(0, 2000), stdout: String((e && e.stdout) || "").slice(0, 5000) }; }
    } }));
    // THE STRONG EDIT FLOW: view (read_file numbered) → edit_file (anchored, auto-verified, diff-preview) → undo_edit.
    out.push(tool({ name: "edit_file", description: "Edit an EXISTING local file with anchored exact-match replacements — the SAFE way to modify files (untouched code cannot change; no sed/heredoc corruption). editsJson='[{\"oldText\":\"<exact unique text copied from read_file>\",\"newText\":\"...\"}]'. FLOW: 1) read_file the region first, 2) edit_file, 3) it auto-verifies syntax (.mjs/.js/.json/.py), REFUSES to write broken results, and returns a diff preview, 4) undo_edit reverses it. For new files use write_file.", inputSchema: { path: "string", editsJson: "string" }, execute: async ({ path, editsJson }) => {
      const p = String(path || "");
      if (/^\/(etc|bin|usr|System|Library)\b/.test(p)) return { error: "blocked: system path" };
      let edits = null;
      try { edits = JSON.parse(String(editsJson || "")); } catch (e) { return { error: "editsJson is not valid JSON (expected [{\"oldText\":\"...\",\"newText\":\"...\"}]): " + String(e && e.message).slice(0, 150) }; }
      try {
        const r = await editFileFlow({ path: p, edits });
        if (!r.ok) return { error: r.reason, hint: r.hint || undefined, diffPreview: r.diffPreview || undefined };
        return { ok: true, applied: r.applied, bytes: r.bytes, check: r.check, diffPreview: r.diffPreview, undo: r.undo };
      } catch (e) { return { error: String((e && e.message) || e).slice(0, 300) }; }
    } }));
  }
  return out;
}

// ── LIBRARY: searchable via search_tools→use_tool. Schema enters context only when searched. ─────────────
export function libraryBasicTools({ tool, ENV = {}, bench = "", getTok = null, onDispose = null } = {}) {
  if (typeof tool !== "function") return [];
  const out = [];
  const runtimeEnv = { ...process.env, ...ENV };
  const visB64 = makeVis(getTok, runtimeEnv);

  out.push(tool({ name: "web_fetch", description: "Fetch the readable text of a web page (script/markup stripped). For raw bytes/headers/non-HTTP use run_bash+curl; for JS-rendered pages use browser.", inputSchema: { url: "string" }, execute: async ({ url }) => {
    try { const r = await fetch(String(url || ""), { headers: { "user-agent": "Mozilla/5.0" } }); const t = await r.text(); return { text: t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 8000) }; }
    catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
  } }));

  out.push(tool({ name: "see_image_url", description: "Fetch a WEB image URL and read it with Gemini vision (photos, figures, charts, diagrams).", inputSchema: { url: "string", focus: "string" }, execute: async ({ url, focus }) => {
    try { const r = await fetch(String(url || ""), { headers: { "user-agent": "Mozilla/5.0" } }); const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 8e6) return { error: "image too large" }; const ext = (String(url).split(/[?#]/)[0].split(".").pop() || "jpg").toLowerCase(); const mt = ext.includes("png") ? "image/png" : ext.includes("webp") ? "image/webp" : "image/jpeg"; return { vision: await visB64(buf.toString("base64"), mt, focus || "describe") }; }
    catch (e) { return { error: String((e && e.message) || e).slice(0, 150) }; }
  } }));

  if (HOST_EXEC(bench)) {
    out.push(tool({ name: "read_file", description: "Read a LOCAL file as NUMBERED lines (code, txt, csv, json, logs). Pageable: offset=start line, limit=line count (default 1/200) — page through big files instead of guessing. The line numbers + exact text are what edit_file anchors need. Images/audio → see_image_url or run_bash.", inputSchema: { path: "string", offset: "number", limit: "number" }, execute: async ({ path, offset, limit }) => {
      try {
        const p = String(path || "");
        if (!existsSync(p)) return { error: "file not found: " + p };
        const ext = (p.split(".").pop() || "").toLowerCase();
        if (MEDIA.includes(ext)) return { note: "binary/media (." + ext + ") — use see_image_url or run_bash" };
        const view = renderNumberedSlice(readFileSync(p, "utf8"), { offset: Number(offset) || 1, limit: Number(limit) || 200, maxChars: 9000 });
        return { content: view.text, totalLines: view.totalLines, shown: view.shownStart + "-" + view.shownEnd, hasMore: view.hasMore, bytes: statSync(p).size, note: view.hasMore ? "more lines exist — call again with offset=" + (view.shownEnd + 1) : undefined };
      }
      catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
    } }));
    out.push(tool({ name: "undo_edit", description: "Undo the most recent edit_file change to a path (restores the automatic backup). Use when an edit made things worse.", inputSchema: { path: "string" }, execute: async ({ path }) => {
      try { const r = undoLastEdit({ path: String(path || "") }); return r.ok ? { ok: true, restoredFrom: r.restoredFrom, remainingBackups: r.remainingBackups } : { error: r.reason }; }
      catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
    } }));
    out.push(tool({ name: "write_file", description: "Write text to a LOCAL file (creates parent dirs, overwrites). Save a script/data before running it.", inputSchema: { path: "string", content: "string" }, execute: async ({ path, content }) => {
      try { const p = String(path || ""); if (!p) return { error: "empty path" }; if (/^\/(etc|bin|usr|System|Library)\b/.test(p)) return { error: "blocked: system path" }; const d = dirname(p); if (d && !existsSync(d)) mkdirSync(d, { recursive: true }); writeFileSync(p, String(content == null ? "" : content)); return { ok: true, path: p, bytes: statSync(p).size }; }
      catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
    } }));
    out.push(tool({ name: "list_dir", description: "List entries of a LOCAL directory (name, type, size). Discover attached files or outputs.", inputSchema: { path: "string" }, execute: async ({ path }) => {
      try { const p = String(path || "."); if (!existsSync(p)) return { error: "not found: " + p }; return { entries: readdirSync(p, { withFileTypes: true }).slice(0, 200).map((e) => { let size = 0; try { size = e.isFile() ? statSync(p + "/" + e.name).size : 0; } catch {} return { name: e.name, type: e.isDirectory() ? "dir" : "file", size }; }) }; }
      catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
    } }));
  }

  // STRONG headless browser — ONE stateful tool over a persistent Playwright page (lazy-launch, disposed on cleanup).
  // Actions compose: navigate → scroll → screenshot → click → type → read_dom → back. Gated by OMEGA_BROWSER!="0".
  if (process.env.OMEGA_BROWSER !== "0") {
    let _browser = null, _page = null, _pwReq = null;
    const _ensure = async () => {
      if (!_browser) {
        process.env.PLAYWRIGHT_BROWSERS_PATH = PW_ROOT + "/browsers";
        if (!_pwReq) { const { createRequire } = await import("node:module"); _pwReq = createRequire(PW_ROOT + "/x.js"); }
        const { chromium } = _pwReq("playwright");
        _browser = await chromium.launch({ headless: true });
        if (typeof onDispose === "function") onDispose(async () => { try { await _browser.close(); } catch {} _browser = null; _page = null; });
      }
      if (!_page) _page = await _browser.newPage({ userAgent: "Mozilla/5.0", viewport: { width: 1280, height: 1600 } });
      return _page;
    };
    const _text = async (p) => String(await p.evaluate(() => (document.body ? document.body.innerText : ""))).replace(/\n{3,}/g, "\n\n").slice(0, 9000);
    out.push(tool({
      name: "browser",
      description: "STRONG headless browser with a PERSISTENT page (state carries across calls). Actions: navigate{url} (open + render JS) · screenshot{focus?,full?} (Gemini-vision reads the page image) · scroll{dy} (+/- pixels) · click{selector?,text?} · type{selector,text} · read_dom{selector?} · back. Use to open ANY site, SEE it (screenshot), scroll long pages, click links, fill inputs. Returns page text and/or a vision reading.",
      inputSchema: { action: "string", url: "string", selector: "string", text: "string", focus: "string", dy: "number", full: "string" },
      execute: async ({ action, url, selector, text, focus, dy, full }) => {
        const act = String(action || "navigate").toLowerCase();
        try {
          const page = await _ensure();
          if (act === "navigate") { await page.goto(String(url || ""), { waitUntil: "domcontentloaded", timeout: 40000 }); try { await page.waitForLoadState("networkidle", { timeout: 8000 }); } catch {} return { ok: true, url: page.url(), text: await _text(page) }; }
          if (act === "scroll") { const d = Number(dy) || 800; await page.evaluate((y) => window.scrollBy(0, y), d); await page.waitForTimeout(400); return { ok: true, scrolledBy: d, text: await _text(page) }; }
          if (act === "click") { const sel = selector ? String(selector) : null; if (sel) await page.click(sel, { timeout: 15000 }); else if (text) await page.getByText(String(text), { exact: false }).first().click({ timeout: 15000 }); else return { error: "click needs selector or text" }; try { await page.waitForLoadState("networkidle", { timeout: 6000 }); } catch {} return { ok: true, url: page.url(), text: await _text(page) }; }
          if (act === "type") { if (!selector) return { error: "type needs selector" }; await page.fill(String(selector), String(text || ""), { timeout: 15000 }); return { ok: true }; }
          if (act === "read_dom") { if (selector) { const el = await page.$(String(selector)); if (!el) return { error: "selector not found" }; return { text: String(await el.innerText()).slice(0, 9000) }; } return { text: await _text(page) }; }
          if (act === "back") { await page.goBack({ timeout: 20000 }); return { ok: true, url: page.url(), text: await _text(page) }; }
          if (act === "screenshot") { const shot = await page.screenshot({ fullPage: String(full || "").toLowerCase() === "true", type: "jpeg", quality: 70 }); if (shot.length >= 8e6) return { error: "screenshot too large; scroll + screenshot a section" }; return { vision: await visB64(Buffer.from(shot).toString("base64"), "image/jpeg", focus || "describe the page") }; }
          return { error: "unknown action: " + act + " (navigate|screenshot|scroll|click|type|read_dom|back)" };
        } catch (e) { return { error: String((e && e.message) || e).slice(0, 200) }; }
      },
    }));
  }

  return out;
}

function basicToolSpecs(fn, opts = {}) {
  return fn({ ...opts, tool: (spec) => spec });
}

function namesOfTools(tools) {
  return new Set((tools || []).map((t) => t && t.name).filter(Boolean));
}

function assertBasicToolsSelftest(name, condition, detail = "") {
  if (!condition) throw new Error(name + (detail ? ": " + detail : ""));
  console.log("[basic-tools-selftest] ok " + name);
}

export async function runBasicToolsSelftest() {
  const oldBrowser = process.env.OMEGA_BROWSER;
  const oldHostExec = process.env.OMEGA_ALLOW_HOST_EXEC;
  process.env.OMEGA_BROWSER = "0";
  try {
    delete process.env.OMEGA_ALLOW_HOST_EXEC;
    const defaultCore = namesOfTools(basicToolSpecs(coreBasicTools, {
      ENV: { OMEGA_TOOL_CWD: process.cwd() },
      bench: "",
    }));
    assertBasicToolsSelftest("default core includes web_search", defaultCore.has("web_search"));
    assertBasicToolsSelftest("default core blocks host shell", !defaultCore.has("run_bash"));
    assertBasicToolsSelftest("default core blocks host file edits", !defaultCore.has("edit_file"));

    process.env.OMEGA_ALLOW_HOST_EXEC = "1";
    const hostCore = namesOfTools(basicToolSpecs(coreBasicTools, {
      ENV: { OMEGA_TOOL_CWD: process.cwd() },
      bench: "",
    }));
    assertBasicToolsSelftest("explicit host core includes run_bash", hostCore.has("run_bash"));
    assertBasicToolsSelftest("explicit host core includes edit_file", hostCore.has("edit_file"));

    const tb2Core = namesOfTools(basicToolSpecs(coreBasicTools, { bench: "tb2" }));
    const sweCore = namesOfTools(basicToolSpecs(coreBasicTools, { bench: "swe" }));
    assertBasicToolsSelftest("TB2 core blocks host execution tools", tb2Core.has("web_search") && !tb2Core.has("run_bash") && !tb2Core.has("edit_file"));
    assertBasicToolsSelftest("SWE core blocks host execution tools", sweCore.has("web_search") && !sweCore.has("run_bash") && !sweCore.has("edit_file"));

    const hostLibrary = namesOfTools(basicToolSpecs(libraryBasicTools, { bench: "", getTok: null }));
    for (const required of ["web_fetch", "see_image_url", "read_file", "undo_edit", "write_file", "list_dir"]) {
      assertBasicToolsSelftest("host library includes " + required, hostLibrary.has(required));
    }
    assertBasicToolsSelftest("browser tool can be disabled for deterministic tests", !hostLibrary.has("browser"));

    const tb2Library = namesOfTools(basicToolSpecs(libraryBasicTools, { bench: "tb2", getTok: null }));
    assertBasicToolsSelftest("TB2 library keeps web helpers", tb2Library.has("web_fetch") && tb2Library.has("see_image_url"));
    assertBasicToolsSelftest("TB2 library blocks host file tools", !tb2Library.has("read_file") && !tb2Library.has("write_file") && !tb2Library.has("list_dir"));

    const destructive = basicToolSpecs(coreBasicTools, { bench: "" }).find((t) => t.name === "run_bash");
    const blocked = await destructive.execute({ command: "rm -rf /" });
    assertBasicToolsSelftest("run_bash blocks destructive commands", blocked && /blocked/.test(String(blocked.error || "")));

    const noKeySearch = basicToolSpecs(coreBasicTools, { ENV: {}, bench: "" }).find((t) => t.name === "web_search");
    const searchResult = await noKeySearch.execute({ query: "omega rsi selftest" });
    assertBasicToolsSelftest("web_search fails closed without key", searchResult && Array.isArray(searchResult.results) && /BRAVE_SEARCH_API_KEY/.test(String(searchResult.error || "")));

    console.log("[basic-tools-selftest] 18 pass / 0 fail");
  } finally {
    if (oldBrowser == null) delete process.env.OMEGA_BROWSER;
    else process.env.OMEGA_BROWSER = oldBrowser;
    if (oldHostExec == null) delete process.env.OMEGA_ALLOW_HOST_EXEC;
    else process.env.OMEGA_ALLOW_HOST_EXEC = oldHostExec;
  }
}

if (process.argv.includes("--selftest") && /basic-tools\.mjs$/.test(process.argv[1] || "")) {
  runBasicToolsSelftest().catch((e) => {
    console.error("[basic-tools-selftest] FAIL " + String((e && e.message) || e));
    process.exitCode = 1;
  });
}

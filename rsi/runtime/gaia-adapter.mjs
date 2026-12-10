// GAIA per-benchmark ADAPTER for the ONE society-org.
// Preserves the exact-match scorer and reusable member-solving tools from the
// original GAIA research harness: web search/fetch, attachment reading,
// see_image_url via Gemini vision, run_python on a persistent sandboxed py-kernel).
// NOTHING invented: the grade is the proven exact-match verifier (now run by the grading service);
// the gold is hidden in `_gold` and NEVER exposed to members.
//
// CONTRACT (ESM):
//   export function load()            -> array of {id, benchmark:'gaia', ...visibleFields, _gold}
//   export function memberTools(ctx)  -> [tool,...]  ctx={provider,kernelFactory,runAgent,tool,getTok,ENV}
//   export function brief(task)       -> member instruction string
//   export function shapeAnswer(question, answer) -> the answer in the question's required format
//
// GRADING (C3b step 2a): this adapter no longer grades. The GAIA exact-match scorer is gaiaScore in
// rsi/runtime/omega-org/benchmark-graders.mjs, which only the grading service loads, from the pinned base commit (the
// oracle() and the scorer copy that used to live here were not called by the runner). The runner strips _gold from every
// task at load time and registers it with the grading service (rsi/runtime/omega-org/task-reference.mjs).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
const require = createRequire(import.meta.url);

const RUNTIME_LAYOUT = resolveRuntimeLayout();
const RUNS = RUNTIME_LAYOUT.runtimeRoot;
const CORE_ROOT = RUNTIME_LAYOUT.workspaceRoot;
const CTX = RUNTIME_LAYOUT.contextRoot;
// TEST-SPLIT MODE: point at gaia_test.json (no gold) via OMEGA_GAIA_TASKS_FILE to produce a leaderboard
// submission by running the REAL society on the official test set. When a task has no gold, the runner's oracle
// router harvests the society's proposed answer to OMEGA_GAIA_SUBMISSION_FILE instead of grading.
const TASKS_FILE = process.env.OMEGA_GAIA_TASKS_FILE || path.resolve(CTX, "gaia/gaia165.json");
const SANDBOX_FILE = process.env.OMEGA_SANDBOX_PREAMBLE || path.resolve(CTX, "sandbox_preamble.py");
const SAFE_EXTRACT = process.env.OMEGA_SAFE_EXTRACT || path.resolve(CTX, "safe_extract.py");
const PY = RUNTIME_LAYOUT.python;
const MODEL = "gemini-3.5-flash";
function resolveGaiaPath(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  return path.isAbsolute(s) ? s : path.resolve(CORE_ROOT, s);
}

// ── ANSWER-SHAPING organ — retained from the original GAIA research harness.
// GAIA is exact-match graded
// (gaiaScore) so a correct-but-misformatted number scores 0; shapeAnswer applies the
// question's required FORMAT (unit-scale divide, table-driven round, list spacing)
// in PURE CODE before grading. CONSERVATIVE: untouched if no constraint keyword.
const PRECISION_TABLE = { picometer: 3, "nearest picometer": 3, "nearest hundredth": 2, "nearest thousandth": 3, "nearest tenth": 1 };
function applyConstraintSpec(raw, spec) {
  if (!spec || !raw) return raw;
  let a = String(raw).trim(); const scales = { thousand: 1e3, million: 1e6, billion: 1e9 };
  if (spec.unit_scale && scales[spec.unit_scale]) { const n = Number(a.replace(/[$,%\s]/g, "")); if (!isNaN(n)) a = String(n / scales[spec.unit_scale]); }
  if (spec.precision_decimals != null) { const n = Number(a.replace(/[$,%\s]/g, "")); if (!isNaN(n)) a = (+n.toFixed(spec.precision_decimals)).toString(); }
  if (spec.list_ordering === "alphabetical") { let p = a.split(/[,;]/).map((s) => s.trim()).filter(Boolean); p.sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase())); a = p.join((spec.list_separator || ",") + (spec.list_spaces === false ? "" : " ")); }
  else if (spec.list_separator && /[,;]/.test(a)) { let p = a.split(/[,;]/).map((s) => s.trim()).filter(Boolean); a = p.join(spec.list_separator + (spec.list_spaces === false ? "" : " ")); }
  return a;
}
export function shapeAnswer(question, answer) {
  if (!answer) return answer;
  // PURELY DETERMINISTIC question-scan — NO LLM extractor (conservative: untouched if no constraint keyword).
  const spec = {}; const ql = String(question).toLowerCase();
  for (const [k, v] of Object.entries(PRECISION_TABLE)) { if (ql.includes(k)) { spec.precision_decimals = v; break; } }
  if (/how many thousand|in thousands/i.test(question)) spec.unit_scale = "thousand";
  if (/how many million|in millions/i.test(question)) spec.unit_scale = "million";
  if (/how many billion|in billions/i.test(question)) spec.unit_scale = "billion";
  if (/no whitespace|no spaces|without spaces/i.test(question)) spec.list_spaces = false;
  if (!Object.keys(spec).length) return answer; // CONSERVATIVE: no detected constraint => leave the answer untouched
  return applyConstraintSpec(answer, spec);
}

// ── load() — tasks with gold HIDDEN inside _gold (never shown to members) ────
export function load() {
  const raw = JSON.parse(readFileSync(TASKS_FILE, "utf8"));
  // Explicitly list VISIBLE fields — do NOT spread the row (that would leak `gold`).
  return raw.map((t) => ({
    id: t.id,
    benchmark: "gaia",
    question: t.question,
    level: t.level,
    file_name: t.file_name || "",
    path: resolveGaiaPath(t.path || ""),
    _gold: t.gold,            // hidden ground truth — the runner moves it to the grading service at load
  }));
}

// ── brief() — the benchmark-aware member instruction ─────────────────────────
export function brief(task) {
  const fileNote = task.path && String(task.path).trim()
    ? `\n[LOCAL FILE at: ${task.path} — use read_file (image/audio go through Gemini vision/transcription; docs through the parser). If the question references an ONLINE photo/figure/chart, use see_image_url.]`
    : "";
  return [
    "You are solving a GAIA question. GAIA is graded by EXACT MATCH against a hidden gold answer.",
    "",
    "QUESTION:",
    task.question + fileNote,
    "",
    "How to work:",
    "- Use web_search + web_fetch to find authoritative sources; cross-check before trusting a claim.",
    "- Use read_file for any local attachment, see_image_url for any web image/figure/chart.",
    "- Local AUDIO (mp3/m4a/wav/flac)? Use audio_analyze (focus='what is said' for speech, or 'what instrument/song' for music).",
    "- Local VIDEO (mp4/mov/avi)? Use video_analyze (samples frames; good for 'what happens' or 'count the X').",
    "- Use run_python for any arithmetic, parsing, counting, unit conversion, or list building.",
    "",
    "ANSWER FORMAT (critical — exact match): answer EXACTLY in the format the question asks.",
    "  * A number? give only the number, no units/commas/$ unless asked; respect any rounding/precision/scale (e.g. 'in thousands', 'nearest hundredth').",
    "  * A list? use the asked separator and ordering, with no extra words.",
    "  * A short string? give the minimal exact string, no surrounding prose.",
    "",
    "When you are confident, submit by calling propose_solution({ answer: \"<your exact answer>\" }).",
    "Propose your BEST single answer in the asked format.",
  ].join("\n");
}

// ── memberTools(ctx) — reusable GAIA solving tools ───────────────────────────
// ctx = { provider, kernelFactory, runAgent, tool, getTok, ENV }
export function memberTools(ctx) {
  const tool = ctx.tool;
  const getTok = ctx.getTok;
  const ENV = ctx.ENV || {};
  const project = String(ENV.OMEGA_VERTEX_PROJECT || ENV.GOOGLE_CLOUD_PROJECT || process.env.OMEGA_VERTEX_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  // kernelFactory comes from the org; fall back to importing createPyKernel so run_python
  // is never a no-op even when the org omits it.
  let kernelFactory = ctx.kernelFactory;

  // Gemini vision over base64.
  async function visB64(b64, mt, focus) {
    if (!project) return "(vision unavailable: set OMEGA_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT)";
    const tk = await getTok();
    const r = await fetch(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/endpoints/openapi/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tk}` },
      body: JSON.stringify({ model: "google/" + MODEL, messages: [{ role: "user", content: [{ type: "text", text: "Extract ALL detail relevant to: " + focus }, { type: "image_url", image_url: { url: `data:${mt};base64,${b64}` } }] }] }),
    });
    const j = await r.json();
    return (((j.choices || [{}])[0].message || {}).content) || "(vision failed)";
  }
  // mime by extension — m4a MUST be audio/mp4 (proven HTTP 200), NOT audio/mpeg. flac/wav/ogg/aac supported natively.
  const AUDIO_MIME = { mp3: "audio/mpeg", mpeg: "audio/mpeg", mpga: "audio/mpeg", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg" };
  // Gemini NATIVE audio over inline_data (generateContent). Full fidelity (NO downsample/transcode — that would
  // destroy music/instrument tasks); `focus` drives transcription-vs-music-description. Verified up to 33MB b64.
  async function gAudio(p, focus, mimeOverride) {
    if (!project) return "(audio unavailable: set OMEGA_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT)";
    const b = readFileSync(p).toString("base64"); const tk = await getTok();
    const ext = String(p).split(".").pop().toLowerCase();
    const mime = mimeOverride || AUDIO_MIME[ext] || "audio/mpeg";
    const prompt = "You are given an audio file. " + (focus ? "Focus: " + focus + ". " : "")
      + "If the focus is about spoken words, give a faithful TRANSCRIPTION. If it is about music/sound (instrument, genre, song, melody, tempo), DESCRIBE what you hear precisely. Otherwise do both.";
    const r = await fetch(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${MODEL}:generateContent`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tk}` },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: { mimeType: mime, data: b } }] }] }),
    });
    const j = await r.json();
    const text = ((((j.candidates || [{}])[0].content || {}).parts || [{}])[0].text);
    if (text) return text;
    return "(audio failed" + (j.error ? ": " + JSON.stringify(j.error).slice(0, 200) : "") + ")";
  }
  // back-compat alias (read_file path used gAudioFile before; now routes through the mime-correct gAudio).
  const gAudioFile = (p, f) => gAudio(p, f);
  function pyEx(p) { const abs = resolveGaiaPath(p); if (!existsSync(abs)) return "file not found: " + abs; try { const { execFileSync } = require("node:child_process"); return execFileSync(PY, [SAFE_EXTRACT, abs], { timeout: 120000, maxBuffer: 5e6 }).toString().slice(0, 7000); } catch { return "extract error: " + abs; } }
  async function gVisionFile(p, f) { const abs = resolveGaiaPath(p); if (!existsSync(abs)) return "file not found: " + abs; const b = readFileSync(abs).toString("base64"); const e = abs.split(".").pop().toLowerCase(); return visB64(b, e === "png" ? "image/png" : "image/jpeg", f); }
  async function gAudioFileResolved(p, f) { const abs = resolveGaiaPath(p); if (!existsSync(abs)) return "file not found: " + abs; return await gAudioFile(abs, f); }
  async function readSmart(p, f) { const abs = resolveGaiaPath(p); const e = String(abs).split(".").pop().toLowerCase(); if (["png", "jpg", "jpeg"].includes(e)) return await gVisionFile(abs, f); if (["mp3", "wav", "m4a"].includes(e)) return await gAudioFileResolved(abs, f); return pyEx(abs); }

  // CLEAN-GAIA (anti-cheat): GAIA's VALIDATION answers are PUBLIC (HuggingFace dataset/leaderboard), so the web tools
  // could RETRIEVE the answer instead of reasoning to it — inflating accuracy past true SOTA. Block those answer-source
  // domains so the gaia number is a CLEAN reasoning measure. Default-ON; OMEGA_GAIA_NOCHEAT=0 restores raw web access.
  const _gaiaNoCheat = process.env.OMEGA_GAIA_NOCHEAT !== "0";
  const _GAIA_BLOCKED = /huggingface\.co|hf\.co|gaia-benchmark|paperswithcode\.com[^ ]*gaia|githubusercontent\.com[^ ]*gaia|github\.com\/[^ ]*gaia[^ ]*\/(blob|raw|tree)|kaggle\.com[^ ]*gaia|opendatalab|gaia.?dataset/i;
  const _blockedDomain = (u) => _gaiaNoCheat && _GAIA_BLOCKED.test(String(u || ""));
  // Brave web search plus page fetch.
  async function brave(query) {
    try {
      const r = await fetch("https://api.search.brave.com/res/v1/web/search?q=" + encodeURIComponent(query) + "&count=8", { headers: { "X-Subscription-Token": ENV.BRAVE_SEARCH_API_KEY, "Accept": "application/json" } });
      const j = await r.json();
      return ((j.web || {}).results || []).map((x) => ({ title: x.title, url: x.url, description: x.description })).filter((x) => !_blockedDomain(x.url));
    } catch { return []; }
  }
  // Gemini-native Google Search grounding — payment-free, GEMINI-ONLY-compliant search used when Brave is
  // unavailable (e.g. HTTP 402 Payment Required). Returns the grounded synthesis + cited sources; blocked
  // GAIA-answer domains are filtered from sources. Uses the Vertex SA token (getTok) + global Gemini already in scope.
  async function gground(query) {
    try {
      if (!project) return [];
      const tk = await getTok();
      const r = await fetch(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${MODEL}:generateContent`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tk}` },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: String(query || "") }] }], tools: [{ googleSearch: {} }] }),
      });
      const j = await r.json();
      const c = ((j.candidates || [])[0]) || {};
      const text = (((c.content || {}).parts) || []).map((p) => p.text || "").join("").trim();
      const chunks = ((c.groundingMetadata || {}).groundingChunks) || [];
      const sources = chunks.map((ch) => (ch && ch.web) ? { title: ch.web.title || "source", url: ch.web.uri || "", description: "" } : null).filter((s) => s && s.url && !_blockedDomain(s.url));
      const out = text ? [{ title: "grounded synthesis", url: (sources[0] || {}).url || "", description: text.slice(0, 2000) }] : [];
      return out.concat(sources).slice(0, 8);
    } catch { return []; }
  }
  async function ftext(u) { if (_blockedDomain(u)) return "[blocked: GAIA-answer domain — this benchmark's answers are public there; solve by reasoning, not by fetching the published answer]"; try { const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0" } }); return (await r.text()).replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 8000); } catch { return "err"; } }

  const tools = [
    tool({ name: "web_search", description: "Web search (Brave, with Gemini-grounded fallback when Brave is down). Returns title/url/description for the top results.", inputSchema: { query: "string" }, execute: async ({ query }) => { let results = await brave(query); if (!results.length) results = await gground(query); return { results }; } }),
    tool({ name: "web_fetch", description: "Fetch the full readable text of a web page (script/markup stripped).", inputSchema: { url: "string" }, execute: async ({ url }) => ({ text: await ftext(url) }) }),
    tool({ name: "read_file", description: "Read a LOCAL attachment: images/audio go through Gemini vision/transcription, docs (pdf/xlsx/csv/...) through the parser. REQUIRED for any local image/audio/doc task.", inputSchema: { path: "string", focus: "string" }, execute: async ({ path, focus }) => ({ content: String(await readSmart(path, focus || "")).slice(0, 7000) }) }),
    // run_bash — a REAL shell with network. The sandboxed run_python has no network/subprocess, so the member could
    // not curl an FTP directory listing (Chromium dropped ftp:// in 2020; /pub/... tasks were unanswerable), download
    // a file, hit an API with curl, or use any CLI tool. This closes that whole class: `curl ftp://host/dir/` lists an
    // FTP dir, `curl -sL url`, `wget`, `jq`, etc. 90s timeout; blocks obviously-destructive patterns; bounded output.
    tool({ name: "run_bash", description: "Run a bash shell command (HAS network). Use for FTP listings (curl ftp://host/path/), downloading files (curl -sL URL -o /tmp/f), hitting APIs (curl), or any CLI tool (jq, grep, awk, unzip). The sandboxed run_python has NO network — use run_bash when you need to fetch/list/download. Returns stdout+stderr (truncated). 90s limit.", inputSchema: { command: "string" }, execute: async ({ command }) => {
      const cmd = String(command || "").trim();
      if (!cmd) return { error: "empty command" };
      if (/\brm\s+-rf\s+[\/~]|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{|\bshutdown\b|\breboot\b|>\s*\/dev\/sd|\bchmod\s+-R\s+777\s+\//.test(cmd)) return { error: "blocked: destructive command" };
      try { const { execSync } = require("node:child_process"); const out = execSync(cmd, { timeout: 90000, maxBuffer: 5e6, encoding: "utf8", shell: "/bin/bash" }); return { stdout: String(out).slice(0, 7000) }; }
      catch (e) { return { error: String(e.stderr || e.message || e).slice(0, 2000), stdout: String(e.stdout || "").slice(0, 5000) }; }
    } }),
    tool({ name: "see_image_url", description: "Fetch a WEB image URL and read it with Gemini vision (photos, figures, charts, diagrams). Use for visual evidence on a page.", inputSchema: { url: "string", focus: "string" }, execute: async ({ url, focus }) => { try { const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } }); const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 8e6) return { error: "image too large" }; const ext = (url.split(/[?#]/)[0].split(".").pop() || "jpg").toLowerCase(); const mt = ext.includes("png") ? "image/png" : ext.includes("webp") ? "image/webp" : "image/jpeg"; return { vision: await visB64(buf.toString("base64"), mt, focus || "describe") }; } catch (e) { return { error: String(e.message).slice(0, 120) }; } } }),
    // youtube_frame — yt-dlp downloads the video, ffmpeg extracts the requested
    // frame, and Gemini vision reads it. Fail closed on unavailable dependencies.
    tool({ name: "youtube_frame", description: "Download a YouTube video, extract the frame at a given time (seconds), and read it with Gemini vision. Use for 'what is shown at MM:SS'.", inputSchema: { video_url: "string", seconds: "string", focus: "string" }, execute: async ({ video_url, seconds, focus }) => { try { const { execFileSync } = require("node:child_process"); const vid = path.resolve(CTX, "yt_" + Math.floor(process.hrtime()[1]) + ".mp4"); execFileSync(PY, ["-m", "yt_dlp", "-q", "-f", "worstvideo[height>=360]/best", "-o", vid, video_url], { timeout: 90000 }); const frame = vid + ".jpg"; execFileSync("ffmpeg", ["-y", "-ss", String(parseFloat(seconds) || 0), "-i", vid, "-frames:v", "1", frame], { timeout: 120000 }); const b = readFileSync(frame).toString("base64"); return { vision: await visB64(b, "image/jpeg", focus || "what is shown") }; } catch (e) { return { error: String(e.stderr || e.message).slice(0, 200) }; } } }),
    // audio_analyze — read a LOCAL audio file with Gemini NATIVE audio (generateContent + inline_data). Handles BOTH
    // speech ("what is said" -> transcription) AND music/sound ("what instrument / what song" -> description); the
    // `focus` drives it. Mime is chosen by extension (m4a -> audio/mp4, NOT audio/mpeg). Full fidelity, no transcode
    // (downsampling would destroy instrument/song-ID tasks). ~40MB raw cap (24.6MB gaia files proven to work inline).
    tool({ name: "audio_analyze", description: "Analyze a LOCAL audio file (mp3/m4a/wav/flac/ogg) with Gemini native audio. Use `focus` to drive it: 'what is said' -> a transcription; 'what instrument is playing' / 'identify the song/melody' -> a music/sound description. REQUIRED for any local audio task (speech OR music).", inputSchema: { path: "string", focus: "string" }, execute: async ({ path, focus }) => {
      const abs = resolveGaiaPath(path);
      if (!existsSync(abs)) return { error: "file not found: " + abs };
      try { const sz = require("node:fs").statSync(abs).size; if (sz > 40e6) return { error: "audio file too large (" + (sz / 1e6).toFixed(1) + "MB > 40MB cap)" }; } catch {}
      try { return { content: String(await gAudio(abs, focus || "transcribe and describe")).slice(0, 7000) }; }
      catch (e) { return { error: String(e && e.message || e).slice(0, 200) }; }
    } }),
    // video_analyze — read a LOCAL video file with Gemini. Extracts evenly-spaced frames via ffmpeg (ffprobe -> duration
    // -> sample ~8 frames) and sends them as MULTIPLE image parts in ONE generateContent call so Gemini reasons ACROSS
    // frames ("what happens" is temporal; "count the floor tiles" is single-frame — multi-frame covers both). Frame
    // extraction (not inline upload) is robust for large local videos (e.g. the 24MB .MOV gaia task).
    tool({ name: "video_analyze", description: "Analyze a LOCAL video file (mp4/mov/avi/mkv/webm) with Gemini. Extracts evenly-spaced frames and reads them together so it can answer both 'what happens in the video' and single-frame questions like 'count the floor tiles / what color is X'. Use `focus` to say exactly what to look for. REQUIRED for any local video task.", inputSchema: { path: "string", focus: "string" }, execute: async ({ path, focus }) => {
      const abs = resolveGaiaPath(path);
      if (!existsSync(abs)) return { error: "file not found: " + abs };
      const { execFileSync } = require("node:child_process");
      const fs = require("node:fs");
      const tmp = path.resolve(CTX, "vid_" + Math.floor(process.hrtime()[1]));
      const made = [];
      try {
        let dur = 0;
        try { dur = parseFloat(String(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", abs], { timeout: 30000 }))) || 0; } catch {}
        const N = 8;
        const times = dur > 0 ? Array.from({ length: N }, (_, i) => +(dur * (i + 0.5) / N).toFixed(2)) : Array.from({ length: N }, (_, i) => i * 2);
        const parts = [];
        for (let i = 0; i < times.length; i++) {
          const fr = tmp + "_" + i + ".jpg";
          try { execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(times[i]), "-i", abs, "-frames:v", "1", "-vf", "scale=768:-1", fr], { timeout: 60000, stdio: ["ignore", "ignore", "ignore"] }); } catch { continue; }
          if (!fs.existsSync(fr)) continue;
          made.push(fr);
          parts.push({ inlineData: { mimeType: "image/jpeg", data: fs.readFileSync(fr).toString("base64") } });
        }
        if (!parts.length) return { error: "no frames could be extracted (is ffmpeg/the file ok?)" };
        const tk = await getTok();
        const prompt = "These are " + parts.length + " frames sampled evenly across a video" + (dur ? " (" + dur.toFixed(1) + "s long)" : "") + ", in time order. Analyze them together to answer. Focus: " + (focus || "describe what happens and any countable/visible details") + ". Be precise and concrete.";
        if (!project) return { error: "video analysis unavailable: set OMEGA_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT" };
        const r = await fetch(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${MODEL}:generateContent`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tk}` },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, ...parts] }] }),
        });
        const j = await r.json();
        const text = ((((j.candidates || [{}])[0].content || {}).parts || [{}])[0].text);
        if (!text) return { error: "video analysis failed" + (j.error ? ": " + JSON.stringify(j.error).slice(0, 200) : "") };
        return { content: String(text).slice(0, 7000), frames_analyzed: parts.length };
      } catch (e) { return { error: String(e && (e.stderr || e.message) || e).slice(0, 200) }; }
      finally { for (const f of made) { try { fs.unlinkSync(f); } catch {} } }
    } }),
  ];

  // run_python on a PERSISTENT sandboxed kernel (state survives across calls within a task).
  // Sandbox preamble is exec'd once at kernel startup → import/open/os hooks stay enforced.
  const SANDBOX = (() => { try { return readFileSync(SANDBOX_FILE, "utf8"); } catch { return ""; } })();
  // Resolve kernelFactory (org-supplied, else import createPyKernel from py-kernel.mjs).
  const makeKernel = (typeof kernelFactory === "function")
    ? kernelFactory
    : (() => { const mod = require(RUNS + "/py-kernel.mjs"); return () => mod.createPyKernel(PY, SANDBOX); })();
  let _kernel = null;
  const kernel = () => (_kernel || (_kernel = makeKernel()));
  tools.push(tool({
    name: "run_python",
    description: "Execute Python3 in a PERSISTENT sandboxed session. State PERSISTS across calls within this task: variables, imports, defined functions, and loaded DataFrames are STILL AVAILABLE — build on them step by step. numpy/pandas/scipy/sympy preloaded as np/pd. NO transformers/whisper/datasets.",
    inputSchema: { code: "string" },
    execute: async ({ code }) => { const r = await kernel().run(String(code || ""), 150000); return r.error ? { error: String(r.error).slice(0, 2000) } : { stdout: String(r.stdout || "").slice(0, 7000) }; },
  }));

  // ── browse_page — STRONG browser tool (headless Chromium via Playwright). Renders JS pages, follows the real
  //    DOM, and screenshots the page for Gemini vision. Use when web_fetch returns thin/empty content, the page is
  //    JS-rendered, or you need to SEE the page (images/figures/tables on the page, FTP listings, dynamic content).
  //    Isolated Playwright (omega_ctx/pw-iso) so it works without touching the monorepo workspace. One browser per
  //    member, lazily launched, closed on dispose. (Owner: "Omega lacks a strong browser tool" — this is it.)
  if (process.env.OMEGA_GAIA_BROWSER !== "0") {
    const PW_ROOT = RUNTIME_LAYOUT.playwrightRoot;
    let _browser = null, _pwReq = null;
    const _getBrowser = async () => {
      if (_browser) return _browser;
      process.env.PLAYWRIGHT_BROWSERS_PATH = PW_ROOT + "/browsers";
      if (!_pwReq) { const { createRequire } = await import("node:module"); _pwReq = createRequire(PW_ROOT + "/x.js"); }
      const { chromium } = _pwReq("playwright");
      _browser = await chromium.launch({ headless: true });
      if (typeof ctx.onDispose === "function") ctx.onDispose(async () => { try { await _browser.close(); } catch {} _browser = null; });
      return _browser;
    };
    tools.push(tool({
      name: "browse_page",
      description: "Open a URL in a REAL headless browser (renders JavaScript, follows the live DOM). Returns the rendered page text, and — if `visual:true` or the focus mentions an image/figure/chart/diagram — a Gemini-vision reading of a full-page screenshot. Use this when web_fetch is thin/empty, the page is JS-rendered, or you must SEE the page.",
      inputSchema: { url: "string", focus: "string", visual: "string" },
      execute: async ({ url, focus, visual }) => {
        if (_blockedDomain(url)) return { error: "[blocked: GAIA-answer domain]" };
        let page = null;
        try {
          const browser = await _getBrowser();
          page = await browser.newPage({ userAgent: "Mozilla/5.0" });
          await page.goto(String(url), { waitUntil: "domcontentloaded", timeout: 30000 });
          try { await page.waitForLoadState("networkidle", { timeout: 8000 }); } catch {}
          const text = String(await page.evaluate(() => document.body ? document.body.innerText : "")).replace(/\n{3,}/g, "\n\n").slice(0, 9000);
          const wantVisual = String(visual || "").toLowerCase() === "true" || /image|figure|chart|diagram|photo|picture|visual|screenshot|see |shown|map\b/i.test(String(focus || ""));
          let vision = null;
          if (wantVisual) {
            try { const shot = await page.screenshot({ fullPage: true, type: "jpeg", quality: 70 }); if (shot.length < 8e6) vision = await visB64(Buffer.from(shot).toString("base64"), "image/jpeg", focus || "describe the page"); } catch {}
          }
          await page.close();
          return vision ? { text, vision } : { text };
        } catch (e) { try { if (page) await page.close(); } catch {} return { error: String(e && e.message || e).slice(0, 200) }; }
      },
    }));
  }

  return tools; // m1 tools.json library is now shared GLOBALLY to all members by omega-org.mjs (M1_TOOLS)
}

// The tasks file load() reads, for the promote gate's record of its grading inputs (rsi/runtime/gate-grading-inputs.mjs).
export const GAIA_TASKS_FILE = TASKS_FILE;

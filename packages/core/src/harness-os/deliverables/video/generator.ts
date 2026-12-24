// The VIDEO deliverable engine (kind:"video"). Two-stage, mirroring DESIGN: GEMINI writes the pre-production
// (logline, a shot-by-shot storyboard with per-shot generation prompts, a narration script), then — when a house
// VIDEO model is wired (deps.video, e.g. Veo) — renders the primary shot into a REAL clip, embedded as a data
// URI. HONEST DEGRADE: no video model (or a failure) ⇒ the storyboard + script + shot prompts still deliver
// (real pre-production value), marked mediaUnavailable — never a fake clip, never a hard fail. Content-addressed.

import type { ModelRequest, ContentPart } from "../../../types.js";
import {
  BUSINESS_RULE,
  EXAMPLE_RULE,
  FACTS_RULE,
  capped,
  factsTitle,
  factsTurn,
  normalizeFacts,
  notesHtml,
  readFacts,
  type DeliverableFacts,
  type DeliverableFactsInput
} from "../facts.js";
import type { DeliverableGenerator, GeminiPort } from "../types.js";
import { DeliverableError } from "../errors.js";

export const VIDEO_SPEC_VERSION = "omega-video-spec/v1" as const;

export interface VideoShot {
  readonly n: number;
  readonly description: string;
  /** The concrete generation prompt for THIS shot (used by the video model). */
  readonly prompt: string;
  readonly durationSeconds?: number;
}

export interface VideoSpec extends DeliverableFacts {
  readonly version: typeof VIDEO_SPEC_VERSION;
  readonly title: string;
  readonly brief: string;
  readonly logline: string;
  readonly script: string;
  readonly shots: readonly VideoShot[];
  /** The rendered clip (data URI) when a video model produced one; absent under honest degrade. */
  readonly clip?: { readonly dataUri: string; readonly mime: string };
  readonly metadata?: { readonly prompt?: string; readonly generator?: string; readonly mediaUnavailable?: boolean };
}

const MAX_SHOTS = 6;

export const videoGenerator: DeliverableGenerator<VideoSpec> = {
  kind: "video",

  async generate(input, deps): Promise<{ title: string; spec: VideoSpec }> {
    const pre = await generatePreProduction(deps.gemini, input.prompt, readFacts(input.options));
    let clip: VideoSpec["clip"];
    let mediaUnavailable = true;
    if (deps.video !== undefined && pre.shots[0] !== undefined) {
      try {
        const media = await deps.video.generateVideo(pre.shots[0].prompt, pre.shots[0].durationSeconds !== undefined ? { durationSeconds: pre.shots[0].durationSeconds } : {});
        clip = { dataUri: `data:${media.mime};base64,${Buffer.from(media.bytes).toString("base64")}`, mime: media.mime };
        mediaUnavailable = false;
      } catch {
        mediaUnavailable = true; // honest degrade to storyboard
      }
    }
    const spec: VideoSpec = {
      version: VIDEO_SPEC_VERSION,
      title: pre.title,
      brief: input.prompt,
      logline: pre.logline,
      script: pre.script,
      shots: pre.shots,
      ...(clip !== undefined ? { clip } : {}),
      metadata: { prompt: input.prompt, generator: "omega-video/v1", ...(mediaUnavailable ? { mediaUnavailable: true } : {}) },
      ...pre.facts
    };
    return { title: pre.title, spec };
  },

  render(spec: VideoSpec): string {
    return renderVideoHtml(spec);
  },

  async export(spec: VideoSpec, format: string): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    if (format === "mp4" || format === "video") {
      if (spec.clip === undefined) throw new DeliverableError("unsupported_format", "No rendered clip to export (this video has no generated media).");
      const base64 = spec.clip.dataUri.slice(spec.clip.dataUri.indexOf(",") + 1);
      return { bytes: new Uint8Array(Buffer.from(base64, "base64")), mime: spec.clip.mime, filename: `${slug(spec.title)}.mp4` };
    }
    if (format === "html") return { bytes: new TextEncoder().encode(renderVideoHtml(spec)), mime: "text/html", filename: `${slug(spec.title)}.html` };
    throw new DeliverableError("unsupported_format", `Video export supports "mp4" and "html", not "${format}".`);
  }
};

interface PreProduction {
  readonly facts: DeliverableFacts;
  readonly title: string;
  readonly logline: string;
  readonly script: string;
  readonly shots: readonly VideoShot[];
}

async function generatePreProduction(gemini: GeminiPort, brief: string, input: DeliverableFactsInput): Promise<PreProduction> {
  const request: ModelRequest = {
    agent: { id: "video-preprod", instructions: "" } as ModelRequest["agent"],
    messages: [
      { role: "system", content: "You are a video director. For the brief, return ONLY JSON: { \"title\": string, \"logline\": string, \"script\": string (voiceover/narration), \"shots\": [{ \"description\": string, \"prompt\": string (a vivid, self-contained video-generation prompt for this shot), \"durationSeconds\": number }] (2-6) }. No prose, no code fences.\n\n" + [FACTS_RULE, BUSINESS_RULE, EXAMPLE_RULE].join("\n") },
      { role: "user", content: [`Video brief: ${brief}`, ...factsTurn(input)].join("\n") }
    ],
    tools: [],
    modalities: ["text"],
    temperature: 0.7
  };
  const response = await gemini.generate(request);
  return normalize(extractJson(contentToText(response.content)), brief, input);
}

function normalize(raw: unknown, brief: string, input: DeliverableFactsInput): PreProduction {
  const obj = isRecord(raw) ? raw : {};
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : deriveTitle(brief);
  const logline = typeof obj.logline === "string" ? obj.logline.trim() : "";
  const script = typeof obj.script === "string" ? obj.script.trim() : "";
  const shots: VideoShot[] = [];
  const rawShots = Array.isArray(obj.shots) ? obj.shots : [];
  let n = 1;
  for (const shot of rawShots) {
    if (isRecord(shot) && typeof shot.prompt === "string" && shot.prompt.trim()) {
      shots.push({
        n,
        description: typeof shot.description === "string" ? shot.description : `Shot ${n}`,
        prompt: shot.prompt.trim(),
        ...(typeof shot.durationSeconds === "number" ? { durationSeconds: shot.durationSeconds } : {})
      });
      n += 1;
    }
  }
  if (shots.length === 0) shots.push({ n: 1, description: "Establishing shot", prompt: `Cinematic establishing shot for: ${brief}` });
  const cut: string[] = [];
  const kept = capped(shots, MAX_SHOTS, "shots", cut); // cap the KEPT shots, so a prompt-less entry cannot use up a slot
  const facts = normalizeFacts(obj, input, cut);
  return { title: factsTitle(title, facts), logline, script, shots: kept, facts };
}

function renderVideoHtml(spec: VideoSpec): string {
  const player = spec.clip !== undefined
    ? `<video controls src="${escapeAttr(spec.clip.dataUri)}" style="width:100%;border-radius:14px;border:1px solid var(--line)"></video>`
    : `<div class="empty"><strong>Video rendering unavailable on this deployment</strong> — the storyboard + script below are shoot-ready the moment a video model (Veo) is enabled.</div>`;
  const shots = spec.shots.map((s) => `<div class="shot"><span class="sn">Shot ${s.n}${s.durationSeconds ? ` · ${s.durationSeconds}s` : ""}</span><strong>${escapeHtml(s.description)}</strong><p>${escapeHtml(s.prompt)}</p></div>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(spec.title)}</title><style>
:root{--bg:#faf9f7;--ink:#1c1c1b;--dim:#6b6862;--line:#e6e3dd;--accent:#b4552d}@media(prefers-color-scheme:dark){:root{--bg:#16130f;--ink:#efe9df;--dim:#a7a096;--line:#2c2620;--accent:#e08a5b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,Segoe UI,Roboto,sans-serif}.wrap{max-width:920px;margin:0 auto;padding:48px 24px}
.kick{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--accent);font-weight:700}h1{font-size:32px;margin:6px 0 8px}.log{color:var(--dim);font-style:italic}
.script{white-space:pre-wrap;background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:16px;margin:20px 0;color:var(--dim)}
.empty{border:1px dashed var(--line);border-radius:12px;padding:20px 24px;color:var(--dim)}.shot{border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-top:14px}
.shot .sn{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--accent);font-weight:700}.shot strong{display:block;margin:4px 0}.shot p{margin:6px 0 0;color:var(--dim)}
</style></head><body><div class="wrap"><div class="kick">Video</div><h1>${escapeHtml(spec.title)}</h1>${notesHtml(spec)}<p class="log">${escapeHtml(spec.logline)}</p>
${player}${spec.script ? `<div class="script">${escapeHtml(spec.script)}</div>` : ""}<div class="shots">${shots}</div></div></body></html>`;
}

// shared helpers
function extractJson(text: string): unknown { const s = text.indexOf("{"), e = text.lastIndexOf("}"); if (s === -1 || e < s) return {}; try { return JSON.parse(text.slice(s, e + 1)); } catch { return {}; } }
function contentToText(content: string | ContentPart[]): string { return typeof content === "string" ? content : content.map((p) => (p.type === "text" ? p.text : "")).join(""); }
function deriveTitle(brief: string): string { const t = brief.trim().replace(/\s+/g, " "); return t.length > 60 ? `${t.slice(0, 57)}…` : t || "Video"; }
function slug(title: string): string { return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "video"; }
function isRecord(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === "object" && !Array.isArray(v); }
function escapeHtml(s: string): string { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function escapeAttr(s: string): string { return escapeHtml(s).replace(/"/g, "&quot;"); }

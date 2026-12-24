// The IMAGE deliverable engine (kind:"image"). Gemini turns the user's brief into a focused art-direction
// plan, then the optional house IMAGE model (Vertex Imagen) renders the bitmap as a self-contained data URI.
// Honest degrade: without an image provider, or when it fails/safety-filters, the artifact still contains the
// exact prompt, alt text, and production notes so the user gets useful art direction and a verifiable artifact.

import type { ContentPart, ModelRequest } from "../../../types.js";
import {
  BUSINESS_RULE,
  EXAMPLE_RULE,
  FACTS_RULE,
  factsTitle,
  factsTurn,
  normalizeFacts,
  notesHtml,
  readFacts,
  type DeliverableFacts
} from "../facts.js";
import type { DeliverableGenerator, GeminiPort, ImagePort } from "../types.js";
import { DeliverableError } from "../errors.js";

export const IMAGE_SPEC_VERSION = "omega-image-spec/v1" as const;

export interface ImageSpec extends DeliverableFacts {
  readonly version: typeof IMAGE_SPEC_VERSION;
  readonly title: string;
  readonly brief: string;
  /** The concrete prompt sent to the image model. */
  readonly prompt: string;
  /** Accessible alt text/caption for the rendered image. */
  readonly alt: string;
  readonly aspectRatio?: string;
  readonly negativePrompt?: string;
  readonly image?: { readonly dataUri: string; readonly mime: string };
  readonly metadata?: { readonly prompt?: string; readonly generator?: string; readonly mediaUnavailable?: boolean };
}

interface ImagePlan {
  readonly facts: DeliverableFacts;
  readonly title: string;
  readonly prompt: string;
  readonly alt: string;
  readonly aspectRatio?: string;
  readonly negativePrompt?: string;
}

export const imageGenerator: DeliverableGenerator<ImageSpec> = {
  kind: "image",

  async generate(input, deps): Promise<{ title: string; spec: ImageSpec }> {
    const plan = await generatePlan(deps.gemini, input.prompt, input.options);
    let image: ImageSpec["image"];
    let mediaUnavailable = true;

    if (deps.image !== undefined) {
      try {
        const generated = await deps.image.generateImages(plan.prompt, {
          ...(plan.aspectRatio !== undefined ? { aspectRatio: plan.aspectRatio } : {}),
          ...(plan.negativePrompt !== undefined ? { negativePrompt: plan.negativePrompt } : {}),
          sampleCount: 1
        });
        const first = generated[0];
        if (first !== undefined) {
          image = { dataUri: `data:${first.mime};base64,${Buffer.from(first.bytes).toString("base64")}`, mime: first.mime };
          mediaUnavailable = false;
        }
      } catch {
        mediaUnavailable = true;
      }
    }

    const spec: ImageSpec = {
      version: IMAGE_SPEC_VERSION,
      title: plan.title,
      brief: input.prompt,
      prompt: plan.prompt,
      alt: plan.alt,
      ...(plan.aspectRatio !== undefined ? { aspectRatio: plan.aspectRatio } : {}),
      ...(plan.negativePrompt !== undefined ? { negativePrompt: plan.negativePrompt } : {}),
      ...(image !== undefined ? { image } : {}),
      metadata: { prompt: input.prompt, generator: "omega-image/v1", ...(mediaUnavailable ? { mediaUnavailable: true } : {}) },
      ...plan.facts
    };
    return { title: plan.title, spec };
  },

  render(spec: ImageSpec): string {
    return renderImageHtml(spec);
  },

  async export(spec: ImageSpec, format: string): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    if (format === "image" || format === "png" || format === "jpg" || format === "jpeg" || format === "webp") {
      if (spec.image === undefined) {
        throw new DeliverableError("unsupported_format", "No rendered image to export (this deliverable has no generated media).");
      }
      const base64 = spec.image.dataUri.slice(spec.image.dataUri.indexOf(",") + 1);
      return { bytes: new Uint8Array(Buffer.from(base64, "base64")), mime: spec.image.mime, filename: `${slug(spec.title)}.${extensionFor(spec.image.mime)}` };
    }
    if (format === "html") {
      return { bytes: new TextEncoder().encode(renderImageHtml(spec)), mime: "text/html", filename: `${slug(spec.title)}.html` };
    }
    throw new DeliverableError("unsupported_format", `Image export supports "image", "png", "jpg", "webp", and "html", not "${format}".`);
  }
};

async function generatePlan(gemini: GeminiPort, brief: string, options: Record<string, unknown> | undefined): Promise<ImagePlan> {
  const requestedAspectRatio = cleanAspectRatio(options?.aspectRatio);
  const requestedNegativePrompt = cleanString(options?.negativePrompt);
  const input = readFacts(options);
  const request: ModelRequest = {
    agent: { id: "image-plan", instructions: "" } as ModelRequest["agent"],
    messages: [
      {
        role: "system",
        content:
          "You are a senior image-generation art director. Return ONLY JSON: " +
          '{ "title": string, "prompt": string (a vivid self-contained image prompt), "alt": string, ' +
          '"aspectRatio": "1:1"|"16:9"|"9:16"|"4:3"|"3:4" optional, "negativePrompt": string optional }. ' +
          "No prose, no code fences.\n\n" +
          [FACTS_RULE, BUSINESS_RULE, EXAMPLE_RULE].join("\n")
      },
      {
        role: "user",
        content:
          [`Image brief: ${brief}`, ...factsTurn(input)].join("\n") +
          (requestedAspectRatio !== undefined ? `\nRequested aspect ratio: ${requestedAspectRatio}` : "") +
          (requestedNegativePrompt !== undefined ? `\nAvoid: ${requestedNegativePrompt}` : "")
      }
    ],
    tools: [],
    modalities: ["text"],
    temperature: 0.7
  };
  const response = await gemini.generate(request);
  const raw = extractJson(contentToText(response.content));
  return normalizePlan(raw, normalizeFacts(raw, input), brief, requestedAspectRatio, requestedNegativePrompt);
}

function normalizePlan(raw: unknown, facts: DeliverableFacts, brief: string, requestedAspectRatio: string | undefined, requestedNegativePrompt: string | undefined): ImagePlan {
  const obj = isRecord(raw) ? raw : {};
  const title = cleanString(obj.title) ?? deriveTitle(brief);
  const prompt = cleanString(obj.prompt) ?? `A polished, professional image for: ${brief}. Clean composition, strong lighting, high detail.`;
  const alt = cleanString(obj.alt) ?? title;
  const aspectRatio = requestedAspectRatio ?? cleanAspectRatio(obj.aspectRatio);
  const negativePrompt = requestedNegativePrompt ?? cleanString(obj.negativePrompt);
  return { title: factsTitle(title, facts), prompt, alt, facts, ...(aspectRatio !== undefined ? { aspectRatio } : {}), ...(negativePrompt !== undefined ? { negativePrompt } : {}) };
}

function renderImageHtml(spec: ImageSpec): string {
  const media = spec.image !== undefined
    ? `<figure class="image"><img src="${escapeAttr(spec.image.dataUri)}" alt="${escapeAttr(spec.alt)}"><figcaption>${escapeHtml(spec.alt)}</figcaption></figure>`
    : `<div class="empty"><strong>Image rendering unavailable on this deployment</strong> - the production prompt below is ready to render the moment an image model (Vertex Imagen) is enabled.</div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(spec.title)}</title><style>
:root{--bg:#faf9f7;--ink:#1c1c1b;--dim:#6b6862;--line:#e6e3dd;--accent:#b4552d}@media(prefers-color-scheme:dark){:root{--bg:#16130f;--ink:#efe9df;--dim:#a7a096;--line:#2c2620;--accent:#e08a5b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,Segoe UI,Roboto,sans-serif}.wrap{max-width:960px;margin:0 auto;padding:48px 24px}
.kick{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--accent);font-weight:700}h1{font-size:34px;margin:6px 0 16px}.image{margin:0;border:1px solid var(--line);border-radius:14px;overflow:hidden;background:#fff}
.image img{display:block;width:100%;height:auto}.image figcaption{padding:10px 12px;font-size:13px;color:var(--dim)}.empty{border:1px dashed var(--line);border-radius:12px;padding:20px 24px;color:var(--dim);margin:18px 0}
.prompt{border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-top:18px}.prompt .label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--accent);font-weight:700}.prompt p{margin:6px 0 0;color:var(--dim)}
</style></head><body><div class="wrap"><div class="kick">Image${spec.aspectRatio ? ` - ${escapeHtml(spec.aspectRatio)}` : ""}</div><h1>${escapeHtml(spec.title)}</h1>${notesHtml(spec)}${media}
<div class="prompt"><span class="label">Generation prompt</span><p>${escapeHtml(spec.prompt)}</p>${spec.negativePrompt ? `<p><strong>Avoid:</strong> ${escapeHtml(spec.negativePrompt)}</p>` : ""}</div></div></body></html>`;
}

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return {};
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return {};
  }
}

function contentToText(content: string | ContentPart[]): string {
  return typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function cleanAspectRatio(value: unknown): string | undefined {
  const text = cleanString(value);
  return text !== undefined && /^(1:1|16:9|9:16|4:3|3:4)$/.test(text) ? text : undefined;
}

function deriveTitle(brief: string): string {
  const trimmed = brief.trim().replace(/\s+/g, " ");
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed || "Image";
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "image";
}

function extensionFor(mime: string): string {
  if (mime.includes("jpeg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "png";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

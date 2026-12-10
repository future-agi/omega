// How each built-in vendor route sends each kind of content part. Every row is one run of the same
// agent with one part after the question, against that vendor's recorded reply; the cell is the
// part as the provider put it on the wire, or the error the run stopped with.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { runAgent, type ContentPart } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

export const PARTS: readonly (readonly [string, ContentPart])[] = [
  ["image url, detail high", { type: "image", url: "https://example.com/c.png", imageDetail: "high" }],
  ["image data", { type: "image", mimeType: "image/png", data: PNG }],
  ["file data", { type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQ=" }],
  ["audio data", { type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]
];

const VENDORS = ["openai", "anthropic", "google"] as const;

/** One wire part in short: its type, then each nested scalar field by name, long values cut. */
export function describe(part: unknown): string {
  const fields: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (value === null || typeof value !== "object") {
      const text = String(value);
      fields.push(`${key}=${text.length > 32 ? `${text.slice(0, 20)}...` : text}`);
      return;
    }
    for (const [inner, child] of Object.entries(value)) walk(child, inner);
  };
  const { type, ...rest } = part as { type: string };
  walk(rest, "");
  return [type, ...fields].join(" ");
}

function sentPart(body: Record<string, unknown>): unknown {
  const turns = (body.input ?? body.messages) as { role: string; content: unknown }[];
  const user = turns.find((turn) => turn.role === "user")!;
  return (user.content as unknown[])[1];
}

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const vendor of VENDORS) {
    const model = MODELS[vendor];
    lines.push(model);
    for (const [label, part] of PARTS) {
      let cell: string;
      try {
        const viewer = { name: "Viewer", instructions: "Describe it.", model };
        const input: ContentPart[] = [{ type: "text", text: "What is this?" }, part];
        const { requests } = await withReplay(
          { exchanges: [replyExchange(model, { text: "ok" })] },
          () => runAgent({ ...viewer, modalities: ["text", part.type] }, input)
        );
        cell = describe(sentPart(requests[0]!.body));
      } catch (error) {
        const missing = /required modalities: (.*)\.$/.exec((error as Error).message)?.[1];
        cell = `refused before the call: the provider does not support ${missing}`;
      }
      lines.push(`  ${label.padEnd(24)}${cell}`);
    }
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

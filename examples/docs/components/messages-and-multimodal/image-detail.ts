// What each route sends for an image part's `imageDetail`. Each row is one route. Each column is one
// request whose image has no `imageDetail`, `"high"` or `"original"`, answered by that vendor's
// recorded reply; the cell is the `detail` the provider put on the wire, or `none`.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  chatCompletionsModel,
  runAgent,
  structuredResponsesModel,
  type ImageDetail,
  type ModelProvider
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorReply, withReplay } from "@omega/core/testing";

const vision = (imageDetailPolicy?: "standard" | "original") =>
  chatCompletionsModel({
    id: "vision",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-vl-7b-instruct",
    ...(imageDetailPolicy !== undefined ? { imageDetailPolicy } : {})
  });

export const ROUTES: readonly (readonly [string, () => ModelProvider | string])[] = [
  ["openai:gpt-4o-mini", () => "openai:gpt-4o-mini"],
  [
    "structuredResponsesModel, supportsOriginalImageDetail: true",
    () => structuredResponsesModel({
      id: "responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      supportsOriginalImageDetail: true
    })
  ],
  ["chatCompletionsModel", () => vision()],
  ['chatCompletionsModel, imageDetailPolicy: "standard"', () => vision("standard")],
  ['chatCompletionsModel, imageDetailPolicy: "original"', () => vision("original")],
  ["anthropic:claude-sonnet-4-6", () => "anthropic:claude-sonnet-4-6"]
];

export const DETAILS: readonly (ImageDetail | undefined)[] = [undefined, "high", "original"];

function exchangeFor(route: ModelProvider | string): ReplayExchange {
  if (typeof route === "string") return replyExchange(route, { text: "ok" });
  if (route.id === "responses") return replyExchange(MODELS.openai, { text: "ok" });
  return {
    request: { method: "POST", url: "https://llm.internal.example/v1/chat/completions" },
    response: vendorReply(MODELS.google, { text: "ok" })
  };
}

/** The image part as sent, found in any of the three wire formats. */
function sentImage(body: Record<string, unknown>): Record<string, unknown> {
  const turns = (body.input ?? body.messages) as { role: string; content: Record<string, unknown>[] }[];
  const image = turns.find((turn) => turn.role === "user")!.content[1]!;
  return (image.image_url !== undefined && typeof image.image_url === "object" ? image.image_url : image) as Record<string, unknown>;
}

export async function detailSent(
  build: () => ModelProvider | string,
  imageDetail: ImageDetail | undefined
): Promise<string> {
  const probe = build();
  const input = [
    { type: "text" as const, text: "What is on this receipt?" },
    { type: "image" as const, url: "https://example.com/receipt.png", ...(imageDetail !== undefined ? { imageDetail } : {}) }
  ];
  const { requests } = await withReplay({ exchanges: [exchangeFor(probe)] }, () => {
    const route = build(); // built inside the replay, since a provider keeps the fetch it was built with
    const model = typeof route === "string" ? route : route.id;
    return runAgent(
      { name: "Reader", instructions: "Answer from the image.", model, modalities: ["text", "image"] },
      input,
      typeof route === "string" ? {} : { providers: [route] }
    );
  });
  const detail = sentImage(requests[0]!.body).detail;
  return typeof detail === "string" ? detail : "none";
}

export async function main(): Promise<string[]> {
  const header = ["imageDetail:".padEnd(62), ...DETAILS.map((detail) => (detail ?? "(unset)").padEnd(10))];
  const lines = [header.join("").trimEnd()];
  for (const [label, build] of ROUTES) {
    const cells: string[] = [];
    for (const detail of DETAILS) cells.push((await detailSent(build, detail)).padEnd(10));
    lines.push(`${label.padEnd(62)}${cells.join("")}`.trimEnd());
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

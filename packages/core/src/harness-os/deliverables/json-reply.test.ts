import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../types.js";
import { DELIVERABLE_JSON_REPAIR_INSTRUCTION, askForJsonObject } from "./json-reply.js";
import { generateDeckSpec } from "./deck/spec.js";
import { DeckError } from "./deck/errors.js";
import { generateDocSpec } from "./doc/spec.js";
import { DocError } from "./doc/errors.js";
import { generateSheetSpec } from "./sheet/spec.js";
import { SheetError } from "./sheet/errors.js";

/** A provider that answers each call with the next scripted reply (a thrown Error is raised) and records the requests. */
function sequenced(replies: Array<string | Error>): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "stub:sequenced",
    supports: ["text"],
    requests,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const next = replies[Math.min(requests.length - 1, replies.length - 1)]!;
      if (next instanceof Error) throw next;
      return { content: next };
    }
  };
}

const DOC = JSON.stringify({
  title: "Weekly Shipping",
  metadata: { docType: "brief" },
  blocks: [{ kind: "heading", level: 1, text: "Why" }, { kind: "paragraph", text: "Small releases fail small." }]
});
const SHEET = JSON.stringify({
  title: "Revenue",
  sheets: [{ name: "Sales", columns: [{ key: "a", label: "Item" }, { key: "b", label: "Price" }], rows: [["Pen", 2], ["Ink", 3]] }]
});
const DECK = JSON.stringify({ title: "Pitch", slides: [{ layout: "title", title: "Pitch" }, { layout: "closing", title: "Thanks" }] });
const CUT = DOC.slice(0, 60); // an object cut off at the output cap

describe("deliverable JSON replies: one repair turn", () => {
  it("a reply cut off mid-object is asked for again; the repair request quotes it and keeps the request's settings", async () => {
    const controller = new AbortController();
    const provider = sequenced([CUT, DOC]);
    const spec = await generateDocSpec(provider, { prompt: "why weekly" }, { signal: controller.signal, temperature: 0.2 });
    expect(spec.title).toBe("Weekly Shipping");
    expect(provider.requests).toHaveLength(2);
    const [first, repair] = provider.requests as [ModelRequest, ModelRequest];
    expect(repair.messages).toHaveLength(first.messages.length + 2);
    expect(repair.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(repair.messages.at(-2)).toEqual({ role: "assistant", content: CUT });
    expect(repair.messages.at(-1)).toEqual({ role: "user", content: DELIVERABLE_JSON_REPAIR_INSTRUCTION });
    // The repair asks for the object minified on one line: a cut-off reply is usually a pretty-printed one.
    expect(DELIVERABLE_JSON_REPAIR_INSTRUCTION).toMatch(/ONLY the JSON object, minified on one line/);
    expect(repair.temperature).toBe(0.2);
    expect(repair.reasoningEffort).toBe("");
    expect(repair.signal).toBe(controller.signal);
  });

  it("prose then a valid workbook: the sheet engine repairs too", async () => {
    const provider = sequenced(["Here is a sheet you might like.", SHEET]);
    const spec = await generateSheetSpec(provider, { prompt: "revenue" });
    expect(spec.sheets[0]!.rows.length).toBeGreaterThan(0);
    expect(provider.requests).toHaveLength(2);
  });

  it("prose then a valid deck: the deck engine repairs too", async () => {
    const provider = sequenced(["Sure! A deck about pitching.", DECK]);
    const spec = await generateDeckSpec(provider, { prompt: "pitch" });
    expect(spec.slides.length).toBeGreaterThan(0);
    expect(provider.requests).toHaveLength(2);
  });

  it("a valid first reply costs exactly one call", async () => {
    const provider = sequenced([DOC, "never asked"]);
    await generateDocSpec(provider, { prompt: "why weekly" });
    expect(provider.requests).toHaveLength(1);
  });

  it("two refused replies stop at two calls with generation_failed, carrying the LAST reply as the sample", async () => {
    for (const [run, ErrorType] of [
      [(p: ModelProvider) => generateDocSpec(p, { prompt: "x" }), DocError],
      [(p: ModelProvider) => generateSheetSpec(p, { prompt: "x" }), SheetError],
      [(p: ModelProvider) => generateDeckSpec(p, { prompt: "x" }), DeckError]
    ] as const) {
      const provider = sequenced(["first refusal", "second refusal", "third reply is never asked for"]);
      const error = await run(provider).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ErrorType);
      expect((error as { code: string }).code).toBe("generation_failed");
      expect(JSON.stringify((error as { detail?: unknown }).detail)).toContain("second refusal");
      expect(provider.requests).toHaveLength(2);
    }
  });

  it("a blank reply is not quoted as an empty assistant turn: the ask joins the last user turn", async () => {
    const provider = sequenced(["   ", DOC]);
    await generateDocSpec(provider, { prompt: "why weekly" });
    const [first, repair] = provider.requests as [ModelRequest, ModelRequest];
    expect(repair.messages).toHaveLength(first.messages.length);
    expect(repair.messages.some((m) => m.role === "assistant")).toBe(false);
    const lastUser = repair.messages.at(-1)!;
    expect(lastUser.role).toBe("user");
    expect(String(lastUser.content).startsWith(String(first.messages.at(-1)!.content))).toBe(true);
    expect(String(lastUser.content).endsWith(DELIVERABLE_JSON_REPAIR_INSTRUCTION)).toBe(true);
  });

  it("a failed model call is not repaired: one call, generation_failed naming the call failure", async () => {
    const provider = sequenced([new Error("429 rate limited"), DOC]);
    await expect(generateDocSpec(provider, { prompt: "x" })).rejects.toThrow(/model call failed: 429 rate limited/);
    expect(provider.requests).toHaveLength(1);
  });

  it("an aborted signal stops before the repair turn", async () => {
    const controller = new AbortController();
    const provider: ModelProvider & { requests: ModelRequest[] } = {
      ...sequenced([]),
      requests: [],
      async generate(request) {
        this.requests.push(request);
        controller.abort();
        return { content: "not json" };
      }
    };
    await expect(generateDocSpec(provider, { prompt: "x" }, { signal: controller.signal })).rejects.toBeInstanceOf(DocError);
    expect(provider.requests).toHaveLength(1);
  });

  it("the quoted reply is bounded and content-part replies are read as text", async () => {
    const long = "x".repeat(20_000);
    const provider = sequenced([long, DOC]);
    const request: ModelRequest = {
      agent: { id: "a", name: "a", instructions: "json", model: "stub" },
      messages: [{ role: "user", content: "give json" }],
      tools: []
    };
    const reply = await askForJsonObject(provider, request, () => undefined);
    expect(reply.calls).toBe(2);
    expect(String(provider.requests[1]!.messages.at(-2)!.content).length).toBe(8_000);
    const parts = sequenced([]);
    parts.generate = async (request) => {
      parts.requests.push(request);
      return { content: [{ type: "text", text: DOC.slice(0, 30) }, { type: "text", text: DOC.slice(30) }] } as ModelResponse;
    };
    const fromParts = await askForJsonObject(parts, provider.requests[0]!, (t) => (t === DOC ? (JSON.parse(t) as never) : undefined));
    expect(fromParts).toMatchObject({ calls: 1, text: DOC });
  });
});

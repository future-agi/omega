// Tests for the images-and-files how-to: what each vendor route receives for an image read from
// disk, an image URL and a PDF, against recorded replies in each vendor's own wire format.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createVertexGeminiProvider, runAgent, type ContentPart } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { markTestFetch, type RecordedRequest, replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, PNG, withTempFile } from "./check.ts";
import { askVertexGemini, imageByUrl, imagePart, invoiceQuestion, main, receiptQuestion } from "./image-input.ts";

const PDF = Buffer.from("%PDF-1.4\n% invoice INV-2041\n").toString("base64");

type Block = Record<string, unknown>;
const userBlocks = (request: RecordedRequest, key: "input" | "messages"): Block[] => {
  const turns = request.body[key] as { role: string; content: Block[] | string }[];
  const user = turns.find((turn) => turn.role === "user")!;
  return typeof user.content === "string" ? [{ type: "text", text: user.content }] : user.content;
};

async function ask(model: string, input: ContentPart[]) {
  return withReplay({ exchanges: [replyExchange(model, { text: ANSWER })] }, () =>
    runAgent({ name: "Reader", instructions: "Answer from the attachment only.", model }, input));
}

test("step 1: the image part carries the file's bytes as base64, with its media type", async () => {
  const part = await withTempFile("receipt.png", PNG, (path) => imagePart(path));
  assert.deepEqual(part, { type: "image", mimeType: "image/png", data: PNG });
  const jpeg = await withTempFile("receipt.jpg", PNG, (path) => imagePart(path, "image/jpeg"));
  assert.equal((jpeg as { mimeType: string }).mimeType, "image/jpeg");
});

test("check that it works: OpenAI receives the text and the image as a data URL in one user message", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withTempFile("receipt.png", PNG, (path) =>
    withReplay({ exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] }, () => main(path)));
  assert.equal(result.content, ANSWER);
  assert.deepEqual(userBlocks(requests[0]!, "input"), [
    { type: "input_text", text: "What is the total on this receipt?" },
    { type: "input_image", image_url: `data:image/png;base64,${PNG}` }
  ]);
  assert.equal(requests[0]!.body.instructions, "Answer from the image only.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`answer: ${ANSWER}`]);
});

test("the same parts reach Anthropic as a base64 image block, and Gemini as an image_url data URL", async (t) => {
  t.mock.method(console, "log", () => {});
  await withTempFile("receipt.png", PNG, async (path) => {
    const anthropic = await withReplay({ exchanges: [replyExchange(MODELS.anthropic, { text: ANSWER })] }, () =>
      main(path, MODELS.anthropic));
    assert.deepEqual(userBlocks(anthropic.requests[0]!, "messages")[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG }
    });
    const gemini = await withReplay({ exchanges: [replyExchange(MODELS.google, { text: ANSWER })] }, () =>
      main(path, MODELS.google));
    assert.deepEqual(userBlocks(gemini.requests[0]!, "messages")[1], {
      type: "image_url",
      image_url: { url: `data:image/png;base64,${PNG}` }
    });
  });
});

test("variation: an image URL is sent as the URL, with the detail level you ask for", async () => {
  const { requests } = await ask(MODELS.openai, imageByUrl);
  assert.deepEqual(userBlocks(requests[0]!, "input")[1], {
    type: "input_image",
    image_url: "https://example.com/receipt.png",
    detail: "high"
  });
});

test("variation: a PDF goes to OpenAI as input_file, to Anthropic as a document, and to Gemini as an image_url data URL", async () => {
  await withTempFile("invoice.pdf", PDF, async (path) => {
    const parts = await invoiceQuestion(path);
    assert.equal((parts[1] as { data: string }).data, (await readFile(path)).toString("base64"));

    const openai = await ask(MODELS.openai, parts);
    assert.deepEqual(userBlocks(openai.requests[0]!, "input")[1], {
      type: "input_file",
      filename: "file.pdf",
      file_data: `data:application/pdf;base64,${PDF}`
    });

    const anthropic = await ask(MODELS.anthropic, parts);
    assert.deepEqual(userBlocks(anthropic.requests[0]!, "messages")[1], {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: PDF },
      // Toward Anthropic's own API, documents carry citations by default (the provider's `citations` option).
      citations: { enabled: true }
    });

    const google = await ask(MODELS.google, parts);
    assert.deepEqual(userBlocks(google.requests[0]!, "messages")[1], {
      type: "image_url",
      image_url: { url: `data:application/pdf;base64,${PDF}` }
    });
  });
});

/**
 * A stand-in for Gemini's own API on Vertex AI, which the replay helper does not speak: it records
 * each request and answers with Gemini's response format, as JSON or as an event stream.
 */
function nativeGemini(t: { after: (fn: () => void) => void }) {
  const guarded = globalThis.fetch;
  const requests: { url: string; body: { contents: { role: string; parts: Block[] }[] } }[] = [];
  // Marked as a test's stand-in: a provider built with no `fetch` calls only a marked globalThis.fetch.
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, body: JSON.parse(String(init?.body)) });
    const chunk = {
      candidates: [{ content: { role: "model", parts: [{ text: ANSWER }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 }
    };
    return url.includes(":streamGenerateContent")
      ? new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(chunk), { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = guarded;
  });
  return requests;
}

const VERTEX_MODEL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-3.5-flash";

test("variation: Gemini on Vertex AI receives the image and the PDF as inlineData parts", async (t) => {
  const requests = nativeGemini(t);
  const token = async () => "access-token";
  await withTempFile("receipt.png", PNG, async (path) => {
    assert.equal(await askVertexGemini(await receiptQuestion(path), token), ANSWER);
  });
  await withTempFile("invoice.pdf", PDF, async (path) => {
    assert.equal(await askVertexGemini(await invoiceQuestion(path), token), ANSWER);
  });
  assert.equal(requests.length, 2);
  for (const request of requests) assert.ok(request.url.startsWith(`${VERTEX_MODEL}:`), request.url);
  const userParts = requests.map((request) => request.body.contents.find((turn) => turn.role === "user")!.parts);
  assert.deepEqual(userParts, [
    [{ text: "What is the total on this receipt?" }, { inlineData: { mimeType: "image/png", data: PNG } }],
    [{ text: "What is the invoice number?" }, { inlineData: { mimeType: "application/pdf", data: PDF } }]
  ]);
});

test("variation: Vertex AI's OpenAI-compatible provider sends the PDF as an image_url data URL", async () => {
  const sent: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const compatible = createVertexGeminiProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource: async () => "access-token",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; messages: Array<{ role: string; content: unknown }> };
      sent.push(body);
      // runAgent streams when the provider can: answer as Server-Sent Events then, else as one JSON reply.
      return body.stream === true
        ? new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ANSWER } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: ANSWER } }] });
    }
  });
  await withTempFile("invoice.pdf", PDF, async (path) => {
    const parts = await invoiceQuestion(path);
    await runAgent({ name: "Reader", instructions: "Answer.", model: compatible.id }, parts, { providers: [compatible] });
    const user = sent[0]!.messages.find((message) => message.role === "user")!;
    assert.deepEqual((user.content as unknown[])[1], {
      type: "image_url",
      image_url: { url: `data:application/pdf;base64,${PDF}` }
    });
  });
});

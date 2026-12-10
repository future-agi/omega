/**
 * A keyless stand-in for Vertex AI's native Gemini streaming endpoint, as a `fetch` function:
 *
 *   POST https://<host>/v1/projects/<project>/locations/<location>/publishers/google/models/<model>:streamGenerateContent?alt=sse
 *
 * Each scripted turn is answered as a stream of GenerateContentResponse chunks, the way Gemini sends
 * them: `thought: true` text parts (thinking summaries), visible text parts one chunk at a time, a
 * `functionCall` part carrying a `thoughtSignature`, and `usageMetadata` with `finishReason` on the last
 * chunk. A turn is `{ thoughts?, text?, functionCall?: { name, args, thoughtSignature? }, usage? }` or a
 * function of the parsed request body. `fetch.calls` records `{ url, headers, body }` for every request.
 */
export function fakeGeminiStreamFetch({ turns }) {
  const calls = [];
  let answered = 0;

  async function geminiFetch(url, init = {}) {
    const href = String(url);
    const body = JSON.parse(init.body);
    calls.push({ url: href, headers: { ...init.headers }, body });
    if (!href.endsWith(":streamGenerateContent?alt=sse")) {
      return new Response(JSON.stringify({ error: { message: `fake Gemini: no route for ${href}` } }), { status: 404 });
    }
    answered += 1;
    const entry = turns[answered - 1];
    if (entry === undefined) {
      return new Response(JSON.stringify({ error: { message: `fake Gemini: script exhausted at request ${answered}` } }), { status: 500 });
    }
    const turn = typeof entry === "function" ? entry(body, answered) : entry;

    const parts = [
      ...(turn.thoughts ?? []).map((text) => ({ text, thought: true })),
      ...(turn.text ?? []).map((text) => ({ text })),
      ...(turn.functionCall
        ? [{
            functionCall: { name: turn.functionCall.name, args: turn.functionCall.args },
            ...(turn.functionCall.thoughtSignature ? { thoughtSignature: turn.functionCall.thoughtSignature } : {})
          }]
        : [])
    ];
    // One part per chunk, as a stream delivers them; the last chunk carries the finish reason and usage.
    const chunks = parts.map((part) => ({ candidates: [{ content: { role: "model", parts: [part] } }] }));
    const last = chunks.at(-1) ?? { candidates: [{ content: { role: "model", parts: [] } }] };
    last.candidates[0].finishReason = "STOP";
    if (turn.usage) {
      last.usageMetadata = {
        promptTokenCount: turn.usage.inputTokens,
        candidatesTokenCount: turn.usage.outputTokens,
        thoughtsTokenCount: turn.usage.reasoningTokens ?? 0,
        totalTokenCount: turn.usage.inputTokens + turn.usage.outputTokens + (turn.usage.reasoningTokens ?? 0)
      };
    }
    if (chunks.length === 0) chunks.push(last);
    const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  geminiFetch.calls = calls;
  return geminiFetch;
}

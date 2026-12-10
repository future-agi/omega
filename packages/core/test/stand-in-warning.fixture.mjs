// Run in a fresh process: the stand-in warning is once per process, so each mode needs its own.
// argv[2] is "seam" (a test's own marked fetch), "replay" (withReplay), "install" (installReplayFetch) or "routed"
// (withRoutedReplay). Each makes three model calls through a provider-style fetch lookup, alternating
// defaultModelFetch and globalModelFetch, and prints how many came back.
import { defaultModelFetch, globalModelFetch } from "../src/model-http-fetch.ts";
import { markTestFetch } from "../src/test-fetch-mark.ts";
import { installReplayFetch, replyExchange, vendorEndpoint, withReplay, withRoutedReplay } from "../src/testing.ts";

const MODEL = "openai:gpt-4o-mini";
const url = vendorEndpoint(MODEL).url;
const exchanges = [1, 2, 3].map((n) => replyExchange(MODEL, { id: `0${n}`, text: `answer ${n}` }));

async function threeCalls() {
  let answered = 0;
  for (const pick of [defaultModelFetch, globalModelFetch, defaultModelFetch]) {
    const response = await pick()(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4o-mini", input: "hi" }) });
    if (response.ok) answered += 1;
  }
  return answered;
}

const mode = process.argv[2];
let answered;
if (mode === "seam") {
  const original = globalThis.fetch;
  globalThis.fetch = markTestFetch(async () => new Response("{}", { status: 200 }));
  try {
    answered = await threeCalls();
  } finally {
    globalThis.fetch = original;
  }
} else if (mode === "replay") {
  answered = (await withReplay({ exchanges }, threeCalls)).result;
} else if (mode === "install") {
  const handle = installReplayFetch({ exchanges });
  try {
    answered = await threeCalls();
  } finally {
    handle.restore();
  }
} else if (mode === "routed") {
  answered = (await withRoutedReplay(MODEL, () => ({ text: "answer" }), threeCalls)).result;
} else {
  throw new Error(`unknown mode ${mode}`);
}
process.stdout.write(`${JSON.stringify({ mode, answered })}\n`);

import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { agent, runAgent } from "./framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: memory in an agent run, on every vendor this machine can reach. Two users share one session id and run at
 * once: each run stores its user's fact (asserted on the exact record the runtime wrote), and each user's next run
 * must RECALL only their own record into the prompt (asserted on the runtime's own `memoriesRecalled`, not on the
 * model's wording). A third user in the same session, and the same user in another session, recall nothing.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... pnpm --filter @omega/core exec vitest run src/memory-in-agents.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[memory-in-agents.live] ${liveMatrixSummary(matrix)}`);

/** The same model with a default output cap on every request, so concurrent agent runs stay inside free-tier token-per-minute limits. */
function capOutput<T extends { generate: (request: never, ...rest: never[]) => unknown; stream?: unknown }>(model: T, maxOutputTokens: number): T {
  const capped = (call: unknown) => (request: { maxOutputTokens?: number }, ...rest: unknown[]) =>
    (call as (...a: unknown[]) => unknown).call(model, { ...request, maxOutputTokens: request.maxOutputTokens ?? maxOutputTokens }, ...rest);
  return Object.create(model, {
    generate: { value: capped(model.generate), enumerable: true },
    ...(typeof model.stream === "function" ? { stream: { value: capped(model.stream), enumerable: true } } : {})
  }) as T;
}

const SECRET = "4417-zq";
const OTHER_SECRET = "9083-mx";

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("recalls a stored fact in the next run of the session and not for another user, with two users running at once", { timeout: 240_000 }, async () => {
      // 512, not 128: a reasoning model (Groq's gpt-oss-20b) spends a 128-token cap on reasoning and returns no
      // text, so the runtime's empty-reply retry doubles the calls and the run ends in OMEGA_FINAL_RESPONSE_REQUIRED
      // (measured 2026-10-13). 512 is the matrix's own Groq clamp (LIVE_MATRIX_OUTPUT_CAPS).
      const model = capOutput(vendor.createModel({ maxCalls: 7 }), 512);
      const assistant = agent({
        name: "Locker assistant",
        instructions: "Reply in one short sentence. Answer questions about the user from the remembered context.",
        model: model.id,
        memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: false }
      });
      const memory = new InMemoryMemoryStore();
      const ada = { sessionId: "locker-1", userId: "ada" };
      const bob = { sessionId: "locker-1", userId: "bob" };
      const [first, bobFirst] = await Promise.all([
        runAgent(assistant, `My locker code is ${SECRET}. Please acknowledge.`, { providers: [model], memory, run: ada }),
        runAgent(assistant, `My locker code is ${OTHER_SECRET}. Please acknowledge.`, { providers: [model], memory, run: bob })
      ]);
      expect(first.memoriesRecalled ?? []).toHaveLength(0);
      expect(first.memoriesWritten).toHaveLength(1);
      expect(first.memoriesWritten[0]).toMatchObject({ scope: "session", ownerId: "ada", sessionId: "locker-1", content: `My locker code is ${SECRET}. Please acknowledge.` });
      expect(bobFirst.memoriesWritten[0]).toMatchObject({ scope: "session", ownerId: "bob", sessionId: "locker-1" });

      // Same session id, two users, again at once: only the owner check keeps them apart.
      const [adaSecond, bobSecond] = await Promise.all([
        runAgent(assistant, "What is my locker code?", { providers: [model], memory, run: ada }),
        runAgent(assistant, "What is my locker code?", { providers: [model], memory, run: bob })
      ]);
      const recalled = (out: typeof adaSecond) => (out.memoriesRecalled ?? []).map((r) => JSON.stringify(r.content)).join("|");
      expect(recalled(adaSecond)).toContain(SECRET);
      expect(recalled(adaSecond)).not.toContain(OTHER_SECRET);
      expect(recalled(bobSecond)).toContain(OTHER_SECRET);
      expect(recalled(bobSecond)).not.toContain(SECRET);

      // A third user in the same session recalls nothing at store level; the same user in ANOTHER session recalls
      // nothing through the runtime itself (one more model call).
      expect(await memory.search({ text: "locker code", scopes: ["session"], sessionId: "locker-1", ownerId: "carol" })).toEqual([]);
      const elsewhere = await runAgent(assistant, "What is my locker code?", { providers: [model], memory, run: { sessionId: "locker-2", userId: "ada" } });
      expect(elsewhere.memoriesRecalled ?? []).toHaveLength(0);
      console.info(`[memory-in-agents.live] ${vendor.vendor}: ${model.calls} call(s)`);
    });
  });
}

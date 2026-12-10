import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { createLiveConversation, type LiveConversationEvent } from "./live-conversation.js";
import { createLoopbackRealtimeTransportPair } from "./realtime-transport.js";
import type { InteractionParticipant } from "./interaction-room.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: a live conversation whose agent is a real model on every reachable vendor. Omega must route the
 * committed answer to the human who asked, and a barge-in during the model call must roll the turn back so
 * the stale answer is never delivered.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/live-conversation.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[live-conversation.live] ${liveMatrixSummary(matrix)}`);

const perms = { canSpeak: true, canHear: true, canAddress: true };
const person = (id: string, kind: "human" | "agent"): InteractionParticipant => ({ id, kind, displayName: id, permissions: perms });

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    const build = (maxCalls: number) => {
      const model = vendor.createModel({ maxCalls });
      const [transport] = createLoopbackRealtimeTransportPair();
      const delivered: string[] = [];
      const outcomes: Array<{ ok: boolean; text: string }> = [];
      let seq = 0;
      let now = 1000;
      const conv = createLiveConversation({
        transport, agentId: "A", clock: () => ++now,
        participants: [person("A", "agent"), person("H1", "human"), person("H2", "human")],
        agentTurn: async ({ input }) => {
          try {
            const text = String((await runAgent({ name: "Caller", instructions: "Answer in one short sentence.", model: model.id }, input, { providers: [model] })).content);
            outcomes.push({ ok: true, text });
            return { text };
          } catch (error) {
            outcomes.push({ ok: false, text: error instanceof Error ? error.message : String(error) });
            throw error;
          }
        },
        humanEndpoint: (id, frame) => { delivered.push(`${id}:${JSON.stringify(frame)}`); }
      });
      const signal = (from: string, s: RealtimeTurnSignal) => conv.ingestSignal({ fromId: from, sequence: ++seq, signal: s });
      return { model, conv, delivered, outcomes, signal, now: () => now };
    };

    it("routes the model's committed answer to the human who asked", { timeout: 120_000 }, async () => {
      const { conv, delivered, outcomes, signal, now } = build(3);
      await conv.connect();
      await signal("H1", { kind: "transcript.partial", text: "Reply with exactly this one word and nothing else: PINEAPPLE", timestampMs: now() } as RealtimeTurnSignal);
      await signal("H1", { kind: "manual.commit", timestampMs: now() } as RealtimeTurnSignal);
      await conv.flush();
      const committed = conv.events().filter((e): e is Extract<LiveConversationEvent, { type: "turn_committed" }> => e.type === "turn_committed");
      expect(committed).toHaveLength(1);
      // Say what the model answered and what H1 received, so a miss is diagnosable from the log.
      expect(delivered.some((d) => d.startsWith("H1:") && d.toUpperCase().includes("PINEAPPLE")), `model: ${JSON.stringify(outcomes)}; delivered: ${JSON.stringify(delivered)}`).toBe(true);
    });

    it("a barge-in during the model call rolls the turn back: nothing is delivered", { timeout: 120_000 }, async () => {
      const { model, conv, delivered, outcomes, signal, now } = build(3);
      await conv.connect();
      // Plain prose, not a haiku: counting syllables sends a reasoning model (Groq gpt-oss-20b) past the
      // matrix's 512-token Groq cap with no visible text, which fails the "vendor really answered" check below.
      const asking = signal("H1", { kind: "transcript.partial", text: "Describe a dragon in two short sentences.", timestampMs: now() } as RealtimeTurnSignal);
      await new Promise((r) => setTimeout(r, 50)); // the model call is in flight
      await signal("H2", { kind: "interruption", probability: 0.99, timestampMs: now() } as RealtimeTurnSignal);
      await asking;
      await conv.flush();
      // The vendor really answered (so a dead key / 429 cannot pass this), and Omega then discarded that answer.
      expect(outcomes, `model outcome: ${JSON.stringify(outcomes)}`).toHaveLength(1);
      expect(outcomes[0]?.ok, outcomes[0]?.text).toBe(true);
      expect(outcomes[0]?.text.trim().length).toBeGreaterThan(0);
      expect(model.calls).toBe(1);
      const types = conv.events().map((e) => e.type);
      expect(types).toContain("barge_in");
      expect(types).not.toContain("turn_committed");
      expect(delivered).toEqual([]);
    });
  });
}

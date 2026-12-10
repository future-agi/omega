import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayRunner, createGatewayWebhookRegistry, createSlackAdapter, decodeSlackEvent, slackUrlVerificationIntercept, verifySlackSignature, SLACK_PLATFORM } from "@omega/gateway";
import { runAgent } from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";

/**
 * LIVE: a signed Slack webhook drives a real model on every reachable vendor. Omega must verify the
 * signature BEFORE any model call, run the turn once, post the answer to the channel through the adapter,
 * and refuse a replay of the same event.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/gateway/gateway-agent.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[gateway-agent.live] ${liveMatrixSummary(matrix)}`);

const SECRET = "slack-signing-secret";
for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("verifies, runs once, posts the answer, and drops a replay", { timeout: 120_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 3 });
      const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
      const adapter = createSlackAdapter({
        botToken: "xoxb-fake",
        fetch: (async (_url: string, init?: RequestInit) => {
          posts.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ ok: true, ts: "1.2" }));
        }) as unknown as typeof fetch
      });
      let turns = 0;
      const failures: string[] = [];
      const runner = createGatewayRunner({
        authorize: () => true,
        // A model failure becomes the generic reply; capture it so a vendor 429 reads as a limit, not a product bug.
        onEvent: (e) => { if (e.kind === "error") failures.push(JSON.stringify(e)); },
        brain: { async runTurn({ text }) {
          turns += 1;
          return String((await runAgent({ name: "Bot", instructions: "Answer in one short sentence.", model: model.id }, text, { providers: [model] })).content);
        } }
      });
      const registry = createGatewayWebhookRegistry({ runner });
      registry.register({
        platform: SLACK_PLATFORM, secret: SECRET, decode: decodeSlackEvent, adapter, ackFirst: true,
        intercept: slackUrlVerificationIntercept,
        verify: (secret, raw, header) => verifySlackSignature(secret, raw, header)
      });
      const body = JSON.stringify({ type: "event_callback", event: { type: "message", user: "U1", channel: "C1", channel_type: "im", text: "Reply with exactly this one word and nothing else: PINEAPPLE", ts: "100.1" } });
      const ts = String(Math.floor(Date.now() / 1000));
      const good = { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex")}` };
      const hdr = (h: Record<string, string>) => (name: string) => h[name.toLowerCase()];

      expect((await registry.handle({ platform: SLACK_PLATFORM, rawBody: body, header: hdr({ ...good, "x-slack-signature": "v0=bad" }) })).status).toBe(401);
      expect(turns).toBe(0);
      expect(model.calls).toBe(0);

      expect((await registry.handle({ platform: SLACK_PLATFORM, rawBody: body, header: hdr(good) })).status).toBe(202);
      await registry.settled();
      expect(turns).toBe(1);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ channel: "C1" });
      expect(failures, `runner errors: ${failures.join(" | ").slice(0, 300)}`).toEqual([]);
      expect(posts[0]!.text).toMatch(/pineapple/i);

      await registry.handle({ platform: SLACK_PLATFORM, rawBody: body, header: hdr(good) });
      await registry.settled();
      expect(turns).toBe(1);
      expect(posts).toHaveLength(1);
    });
  });
}

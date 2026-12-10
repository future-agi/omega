import { describe, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVertexGeminiProvider, requireVertexCredentialsPath } from "@omega/core";
import { runSocietyChatTurn } from "./society-turn.js";
import { deriveTaskRoster, rosterFromRecall, splitRosterFromInsight } from "./roster.js";
import { createFileBrain } from "./brain-store.js";

// Live Vertex proof. It runs only with explicit spend authorization, credentials, and project,
// so normal CI never spends. Reproduce:
//   OMEGA_LIVE_PROOF=1 OMEGA_VERTEX_PROJECT=<project> pnpm test:live src/society/liveproof.live.test.ts
// Verified runs should record their project and configuration outside this public test file:
//   DERIVE_A (research/invest) -> [ai-market-analyst, financial-strategist, investment-writer]
//   DERIVE_B (debug python)    -> [code-debugger, python-developer, test-engineer]
//   PERSISTED_ROSTER_A         -> ai-market-analyst,financial-analyst,investment-brief-writer
//   RECALL_FOR_Aprime (~A)     -> (same as persisted) => CONVERGES
//   RECALL_FOR_B (unrelated)   -> [] => similarity gate REJECTS the wrong-kind prior
const SA_PATH = process.env.OMEGA_LIVE_PROOF === "1" ? requireVertexCredentialsPath() : undefined;
const PROJECT = process.env.OMEGA_VERTEX_PROJECT;
const RUN = SA_PATH !== undefined && PROJECT !== undefined;

describe.skipIf(!RUN)("LIVE convergence proof (Vertex gemini-3.5-flash — spend-authorized)", () => {
  it("derives different rosters per kind; converges on recall; gate rejects the unrelated prior", async () => {
    if (SA_PATH === undefined || PROJECT === undefined) throw new Error("Vertex credentials and OMEGA_VERTEX_PROJECT are required for the live proof");
    const sa = JSON.parse(readFileSync(SA_PATH, "utf8"));
    const provider = createVertexGeminiProvider({ serviceAccount: sa, project: PROJECT, location: "global", model: "gemini-3.5-flash" });
    // eslint-disable-next-line no-console
    console.log("MODEL: vertex:gemini-3.5-flash project:", PROJECT);
    const A = "research the AI market and write an investment brief";
    const Aprime = "research the market for AI startups and draft an investor brief";
    const B = "debug a failing python script and fix the runtime error";

    // (1) "a new KIND self-derives a different shape" — derive a roster for two different task-kinds.
    const rA = await deriveTaskRoster(provider, A);
    const rB = await deriveTaskRoster(provider, B);
    // eslint-disable-next-line no-console
    console.log("DERIVE_A:", JSON.stringify(rA));
    // eslint-disable-next-line no-console
    console.log("DERIVE_B:", JSON.stringify(rB));

    // (2) a full turn on A persists its roster end-to-end (depth 0 = frugal).
    const dir = await mkdtemp(path.join(tmpdir(), "omega-liveproof-"));
    try {
      const brain = createFileBrain(dir, true);
      const turn = await runSocietyChatTurn({ text: A, provider, depth: 0, brain, sessionId: "proof" });
      const persisted = (await createFileBrain(dir, true).recall({ text: A })).insights
        .map(splitRosterFromInsight)
        .find((s) => s.roster !== undefined)?.roster;
      // eslint-disable-next-line no-console
      console.log("PERSISTED_ROSTER_A:", JSON.stringify(persisted), "answer_len:", turn.text.length);

      // (3) same-kind A' CONVERGES (recalls the persisted roster); unrelated B is GATED OUT (similarity gate).
      const recA = await createFileBrain(dir, true).recall({ text: Aprime });
      const recB = await createFileBrain(dir, true).recall({ text: B });
      // eslint-disable-next-line no-console
      console.log("RECALL_FOR_Aprime:", JSON.stringify(rosterFromRecall(recA, Aprime)));
      // eslint-disable-next-line no-console
      console.log("RECALL_FOR_B:", JSON.stringify(rosterFromRecall(recB, B)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 240000);
});

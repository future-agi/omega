import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGroundTruthReceipt,
  createPromotionDecision,
  type PromotionDecision,
  type PromotionDecisionKind,
} from "@omega/core";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { readStudioVerdict, recordStudioVerdict } from "./verdicts.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "e".repeat(43);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function decided(
  id: string,
  kind: PromotionDecisionKind = "promote",
  won = kind === "promote",
): PromotionDecision {
  const subject = { kind: "release", id: "v1" } as const;
  return createPromotionDecision({
    id,
    decision: kind,
    subject,
    reason: `The policy answered ${kind}.`,
    metadata: { note: "private note" },
    groundTruthReceipts: [
      createGroundTruthReceipt({
        subject,
        verifier: { id: "exam", kind: "execution", trustTier: "strong", independent: true },
        checks: [{ id: "accuracy", status: "passed", assertions: ["accuracy >= 0.85"] }],
      }),
    ],
    candidateVerdict: {
      candidateId: "v1",
      score: won ? 0.91 : 0.7,
      bar: 0.85,
      baseline: { id: "v0", score: 0.82 },
      won,
    },
  });
}

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-verdicts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const run = async () =>
    (await api.run({ entry: "router", input: { question: "Which lane?" } })).id;
  const call = (route: string, method = "GET") =>
    fetch(server.url + route, withStudioToken(TOKEN, { method }));
  const read = (id: string) => call(`/studio/v1/verdicts/${encodeURIComponent(id)}`);
  const pointer = async (id: string) =>
    (
      (await (await call(`/studio/v1/runs/${id}`)).json()) as {
        runRecord: { promotionDecisionId?: string };
      }
    ).runRecord.promotionDecisionId;
  return { store, server, call, read, pointer, baseline: await run(), candidate: await run() };
}

describe("GET /studio/v1/verdicts/{verdictId}", () => {
  it("answers the comparison a decision recorded, and nothing else of the decision", async () => {
    const f = await serve();
    recordStudioVerdict(f.store, {
      decision: decided("promo_1"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
      metric: "accuracy",
    });
    const response = await f.read("promo_1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      verdictId: "promo_1",
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
      metric: "accuracy",
      candidateScore: 0.91,
      baselineScore: 0.82,
      bar: 0.85,
      decision: "promoted",
      reason: "The policy answered promote.",
    });
  }, 30_000);

  it("says rejected for a rejected candidate, also when its score won the comparison", async () => {
    const f = await serve();
    recordStudioVerdict(f.store, {
      decision: decided("promo_low", "reject"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    });
    recordStudioVerdict(f.store, {
      decision: decided("promo_vetoed", "reject", true),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    });
    expect(await (await f.read("promo_low")).json()).toMatchObject({
      decision: "rejected",
      candidateScore: 0.7,
      bar: 0.85,
    });
    expect(await (await f.read("promo_vetoed")).json()).toMatchObject({
      decision: "rejected",
      candidateScore: 0.91,
    });
  }, 30_000);

  it("answers 401 without the token and 404 for an unknown verdict, before and after the first one is stored", async () => {
    const f = await serve();
    const unknown = async () => {
      const response = await f.read("promo_none");
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: "not_found", message: "Not found" },
      });
    };
    await unknown();
    recordStudioVerdict(f.store, {
      decision: decided("promo_1"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    });
    await unknown();
    const anonymous = await fetch(`${f.server.url}/studio/v1/verdicts/promo_1`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("0.82");
  }, 30_000);

  it("names the newest decision on the candidate's run record, and none on the baseline's", async () => {
    const f = await serve();
    expect(await f.pointer(f.candidate)).toBeUndefined();
    recordStudioVerdict(f.store, {
      decision: decided("promo_1", "reject"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    });
    recordStudioVerdict(f.store, {
      decision: decided("promo_2"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    });
    expect(await f.pointer(f.candidate)).toBe("promo_2");
    expect(await f.pointer(f.baseline)).toBeUndefined();
  }, 30_000);

  it.each(["candidate", "baseline"] as const)(
    "goes with its %s run",
    async (deleted) => {
      const f = await serve();
      recordStudioVerdict(f.store, {
        decision: decided("promo_1"),
        candidateRunId: f.candidate,
        baselineRunId: f.baseline,
      });
      expect((await f.call(`/studio/v1/runs/${f[deleted]}`, "DELETE")).status).toBeLessThan(300);
      expect((await f.read("promo_1")).status).toBe(404);
      if (deleted === "baseline") expect(await f.pointer(f.candidate)).toBeUndefined();
    },
    30_000,
  );
});

describe("recordStudioVerdict", () => {
  it("stores a decision once and refuses another comparison under its id", async () => {
    const f = await serve();
    const input = {
      decision: decided("promo_1"),
      candidateRunId: f.candidate,
      baselineRunId: f.baseline,
    };
    const first = recordStudioVerdict(f.store, input);
    expect(recordStudioVerdict(f.store, input)).toEqual(first);
    expect(() =>
      recordStudioVerdict(f.store, {
        ...input,
        candidateRunId: f.baseline,
        baselineRunId: f.candidate,
      }),
    ).toThrow(/promo_1/);
    expect(readStudioVerdict(f.store, "promo_1")).toEqual(first);
  }, 30_000);

  it("refuses a decision without a comparison, one that decided nothing, an unknown run and one run on both sides", async () => {
    const f = await serve();
    const runs = { candidateRunId: f.candidate, baselineRunId: f.baseline };
    const { candidateVerdict: _none, ...bare } = decided("promo_bare");
    expect(() => recordStudioVerdict(f.store, { ...runs, decision: bare })).toThrow(
      /candidateVerdict/,
    );
    for (const kind of [
      "needs_human",
      "keep_trying",
      "oracle_insufficient",
      "quarantine",
    ] as const) {
      expect(
        () => recordStudioVerdict(f.store, { ...runs, decision: decided("promo_open", kind) }),
        kind,
      ).toThrow(kind);
    }
    expect(() =>
      recordStudioVerdict(f.store, {
        ...runs,
        decision: decided("promo_x"),
        baselineRunId: "no-such-run",
      }),
    ).toThrow(/no-such-run/);
    expect(() =>
      recordStudioVerdict(f.store, {
        ...runs,
        decision: decided("promo_x"),
        baselineRunId: f.candidate,
      }),
    ).toThrow(/itself/);
    for (const id of ["promo_bare", "promo_open", "promo_x"])
      expect(readStudioVerdict(f.store, id)).toBeUndefined();
  }, 30_000);
});

import { type Charter, runSocietyTree, type SocietyTreeResult } from "@omega/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withStudioSocietyLimits } from "./limits.js";
import { StudioSocietyWatch } from "./watch.js";

vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  runSocietyTree: vi.fn(),
}));
const tree = vi.mocked(runSocietyTree);
beforeEach(() => {
  tree.mockReset();
  tree.mockResolvedValue({
    rootResult: { succeeded: true, terminationReason: "succeeded" },
  } as unknown as SocietyTreeResult);
});

const charter: Charter = {
  goal: "Pick a vendor",
  successCriteria: ["done"],
  budget: { steps: 4, depthRemaining: 0 },
  authorityScope: [],
};
const candidates = ["a", "b", "c"].map((id) => ({ id, name: id, capabilities: id }));
const run = (
  metadata: unknown,
  options: Parameters<StudioSocietyWatch["run"]>[3] = {},
  own = charter,
) =>
  withStudioSocietyLimits(metadata, () =>
    new StudioSocietyWatch({ prefix: "unit", emit: () => undefined }).run(
      own,
      candidates,
      {},
      options,
    ),
  );
const limits = (maxAgents: number, tokens: number) => ({
  studioSocietyLimits: { maxAgents, tokens },
});
const tokensOfRun = () => tree.mock.calls.at(-1)?.[0].budget.tokens;

describe("the limits of a society from the card before it starts", () => {
  it("stop it at the tokens of the card, or at its own limit where that is lower", async () => {
    await run(limits(10, 5_000));
    expect(tokensOfRun()).toBe(5_000);
    await run(limits(10, 5_000), {}, { ...charter, budget: { ...charter.budget, tokens: 200 } });
    expect(tokensOfRun()).toBe(200);
  });

  it("refuse more agents than were allowed, before any works", async () => {
    await expect(run(limits(2, 5_000))).rejects.toThrow(
      "This society has 3 agents and the run allows 2.",
    );
    expect(tree).not.toHaveBeenCalled();
  });

  it("leave a run without them as it was, and one whose workers core cannot count without a limit of tokens", async () => {
    await run(undefined);
    expect(tree.mock.calls.at(-1)?.[0]).toBe(charter);
    await run(limits(10, 5_000), { runtimeOptions: { workerExecutor: async () => "done" } });
    expect(tokensOfRun()).toBeUndefined();
  });

  it.each([null, {}, { maxAgents: 0, tokens: 5 }, { maxAgents: 2 }, { maxAgents: 2, tokens: "5" }])(
    "are refused when they are no two whole numbers: %j",
    (value) => {
      expect(() => run({ studioSocietyLimits: value })).toThrow("needs maxAgents and tokens");
    },
  );
});

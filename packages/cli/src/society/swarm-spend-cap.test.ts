/**
 * A swarm never starts without a limit of what it may spend: the one a person set, else a default of tokens for its size.
 * More than ten agents, the number from which the chat asks before they start, need a typed yes.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, type ModelProvider, type ModelRequest } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SWARM_TOKENS_PER_AGENT, swarmSpendCap } from "../chat/hard-budget.js";
import { FEW_AGENTS } from "../chat/swarm-question.js";
import { type SocietyCommandIo, societyCommand } from "../society-command.js";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";
import { runSocietyChatTurn } from "./society-turn.js";
import type { SocietySpendSession } from "./society-usage-ledger.js";

let home: string;
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-swarm-cap-"));
  await import("./member-copies-runtime.js");
}, 120_000);
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

const PARTS = Array.from({ length: 12 }, (_, i) => `Review part-${i + 1}.ts`);

/** Splits the goal into twelve parts; each call uses `tokens`. */
function spender(tokens: number, id = "scripted-model") {
  let calls = 0;
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      calls += 1;
      const prompt = request.messages.map(({ content }) => JSON.stringify(content)).join("\n");
      const usage = { inputTokens: tokens, outputTokens: 0, totalTokens: tokens };
      return prompt.includes("Return the JSON array of independent sub-tasks")
        ? { content: JSON.stringify(PARTS), usage }
        : { content: "Reviewed: no bugs found in this part.", usage };
    },
  };
  return { provider, calls: () => calls };
}

async function run(args: readonly string[], provider: ModelProvider) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: { write: (chunk: string) => ((out += chunk), true) },
    stderr: { write: (chunk: string) => ((err += chunk), true) },
    env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
    workspaceRoot: home,
    isTty: false,
    resolveModel: async () => ({ ok: true, provider }),
  };
  const code = await societyCommand(["run", "--goal", "Review the parts", "--json", ...args], io);
  return { code, err, report: JSON.parse(out) as Record<string, unknown> };
}

describe("the limit of a swarm", () => {
  it("is the one of the run, then the one of the chat, then a default for its size", () => {
    const run = { costUsd: 2 };
    expect(swarmSpendCap({ agents: 50, run, chatLimitUsd: 5 })).toEqual({
      costUsd: 2,
      from: "run",
    });
    expect(swarmSpendCap({ agents: 50, chatLimitUsd: 5 })).toEqual({ costUsd: 5, from: "chat" });
    expect(swarmSpendCap({ agents: 50 })).toEqual({
      tokens: 50 * SWARM_TOKENS_PER_AGENT,
      from: "default",
    });
    expect(swarmSpendCap({ agents: 2 }).tokens).toBe(FEW_AGENTS * SWARM_TOKENS_PER_AGENT);
    const unlimited = swarmSpendCap({ agents: Number.POSITIVE_INFINITY }).tokens;
    expect(Number.isSafeInteger(unlimited)).toBe(true);
  });
});

describe("omega society run", () => {
  it.each(["fixed", "elastic", "tree"])(
    "--route %s without a budget has the default limit",
    async (route) => {
      const { code, report, err } = await run(["--route", route], spender(10).provider);
      expect(code, err).toBe(0);
      expect(report.spendCap).toEqual({ tokens: 10 * SWARM_TOKENS_PER_AGENT, from: "default" });
    },
  );

  it("stops at the default limit with exit code 3 and says how to set another", async () => {
    const { provider, calls } = spender(6 * SWARM_TOKENS_PER_AGENT);
    const { code, report } = await run(["--route", "elastic"], provider);
    expect(code).toBe(3);
    expect(report.terminatedBy).toContain("--token-budget");
    expect(calls()).toBeLessThan(PARTS.length);
  });

  it("keeps the budget that is given", async () => {
    const { report } = await run(["--token-budget", "5000"], spender(10).provider);
    expect(report.spendCap).toEqual({ tokens: 5000, from: "run" });
  });

  it("says on stderr how many agents a large swarm may have and where it stops, and nothing for a small one", async () => {
    const large = await run(["--route", "elastic", "--max-agents", "12"], spender(10).provider);
    expect(large.err).toContain("up to 12 agents");
    expect(large.err).toContain("12,000,000 tokens");
    const small = await run(["--route", "elastic", "--max-agents", "10"], spender(10).provider);
    expect(small.err).not.toContain("agents");
  });

  it("needs none on a model that costs nothing", async () => {
    const { report } = await run(["--route", "tree"], new EchoModelProvider());
    expect(report.spendCap).toBeNull();
  });
});

describe("a team in the chat", () => {
  const elastic = (maxMembers: number, provider: ModelProvider, spend?: SocietySpendSession) =>
    runElasticSocietyChatTurn({
      text: "Review the parts",
      provider,
      maxMembers,
      maxConcurrent: 1,
      splitByParts: true,
      minimumIndependentMembers: 1,
      ...(spend !== undefined ? { spend } : {}),
    });

  it("of more than ten agents stops at the default limit when the chat has none", async () => {
    const { provider, calls } = spender(5 * SWARM_TOKENS_PER_AGENT);
    const result = await elastic(12, provider);
    expect(calls()).toBeLessThan(PARTS.length);
    expect(result.spendStop).toContain("12,000,000 tokens");
    expect(result.text).toContain("/budget");
  });

  it("on the fixed route stops there too", async () => {
    const result = await runSocietyChatTurn({
      text: "Review the parts",
      provider: spender(20 * SWARM_TOKENS_PER_AGENT).provider,
      roles: ["reader", "critic"],
      depth: 0,
      budget: { maxAgents: 12, maxDepth: 0 },
    });
    expect(result.spendStop).toContain("12,000,000 tokens");
  });

  it("of ten agents, or in a chat with a limit of its own, is stopped by that one only", async () => {
    const few = spender(5 * SWARM_TOKENS_PER_AGENT);
    expect((await elastic(10, few.provider)).spendStop).toBeUndefined();
    const own = spender(5 * SWARM_TOKENS_PER_AGENT);
    const capped = { isCapped: () => true, blockReason: () => undefined };
    expect((await elastic(12, own.provider, capped)).spendStop).toBeUndefined();
    const stops: string[] = [];
    const spent = await elastic(12, spender(1).provider, {
      blockReason: () => "session cost budget",
      stopped: (reason) => stops.push(reason),
    });
    expect(spent.spendStop).toBe("session cost budget");
    expect(stops).toEqual(["session cost budget"]);
  });
});

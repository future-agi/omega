import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayCreditsCard } from "./chat/tui/components/GatewayCreditsCard.js";
import { GatewayModelPicker } from "./chat/tui/components/GatewayModelPicker.js";
import { ToolsExplorerOverlay } from "./chat/tui/components/ToolsExplorerOverlay.js";
import { defaultTuiTheme } from "./chat/tui/theme.js";
import { gatewayCreditsCommand } from "./gateway-cli-commands.js";
import { fetchGatewayCredits, fetchGatewayModels, searchGatewayTools } from "./gateway-client.js";

const URL_ = "http://127.0.0.1:9";
const UNREADABLE = "The gateway's answer has no balance that can be read.";
const ROW = {
  id: "tx_a",
  type: "usage",
  amountUsd: -0.25,
  balanceAfterUsd: 11.75,
  createdAt: "2026-12-25T09:00:00Z",
  model: "openai/gpt-5.4",
  note: "a note",
};
const CREDITS = {
  orgId: "o1",
  plan: "pro",
  currency: "USD",
  balanceUsd: 12,
  monthlySpendUsd: 3,
  topUpUrl: "https://example.com/top-up",
  transactions: [ROW],
};

/** A gateway that answers every request with this. */
const answering =
  (body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
const page: typeof fetch = async () =>
  new Response("<!doctype html><title>Sign in to the hotel</title>", {
    status: 200,
    headers: { "content-type": "text/html" },
  });
const credits = (body: unknown) =>
  fetchGatewayCredits({ gatewayUrl: URL_, accessToken: "k", fetchImpl: answering(body) });

function without(record: Record<string, unknown>, field: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));
}

/** The record without the field, and with each kind of value that does not belong there. */
function odd(
  record: Record<string, unknown>,
  field: string,
): ReadonlyArray<readonly [string, Record<string, unknown>]> {
  return [
    ["missing", without(record, field)],
    ...[null, "", "words", 7, true, {}, { a: 1 }, [], [null]].map(
      (value) => [JSON.stringify(value), { ...record, [field]: value }] as const,
    ),
  ];
}

function plain(frame: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  return (frame ?? "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "");
}

function expectReadable(frame: string): void {
  expect(frame).not.toMatch(/undefined|NaN|null|\[object|TypeError/u);
}

async function card(body: unknown): Promise<string> {
  const shown = render(
    <GatewayCreditsCard
      theme={defaultTuiTheme}
      accountLabel="dev@example.com"
      orgName="Example"
      credits={await credits(body)}
      columns={110}
    />,
  );
  return plain(shown.lastFrame());
}

afterEach(() => {
  cleanup();
});

describe("the credit card with an odd answer of the gateway", () => {
  it("shows everything when everything was sent", async () => {
    const frame = await card(CREDITS);
    for (const text of [
      "(pro plan)",
      "$12.00 credit left",
      "$3.00 spent",
      "https://example.com/top-up",
      "2026-12-25 09:00 ",
      "-$0.25",
      "openai/gpt-5.4",
      "$11.75 left",
    ])
      expect(frame).toContain(text);
  });

  it.each(
    ["orgId", "plan", "currency", "topUpUrl", "transactions"].flatMap((field) =>
      odd(CREDITS, field).map(([how, body]) => [field, how, body] as const),
    ),
  )("%s %s: the balance is shown, and nothing that was not said", async (_field, _how, body) => {
    const frame = await card(body);
    expect(frame).toContain("$12.00");
    expectReadable(frame);
  });

  it.each(odd(CREDITS, "monthlySpendUsd").filter(([how]) => how !== "7"))(
    "monthlySpendUsd %s: the balance is shown and the spend is left out",
    async (_how, body) => {
      const frame = await card({ ...body, monthlyLimitUsd: 50 });
      expect(frame).toContain("$12.00 credit left");
      expect(frame).toMatch(/^ *This month {2}the limit is \$50\.00 \(monthly cap\) *$/mu);
      expectReadable(frame);
    },
  );

  it.each(odd(CREDITS, "balanceUsd").filter(([how]) => how !== "7"))(
    "balanceUsd %s: the reason is plain",
    async (_how, body) => {
      await expect(credits(body)).rejects.toThrow(UNREADABLE);
    },
  );

  it.each([
    [-5, "No credit left, $5.00 owed"],
    [0, "No credit left"],
  ])("a balance of %d is said in words, not as credit", async (balanceUsd, words) => {
    const frame = await card({ ...CREDITS, balanceUsd, transactions: [{ ...ROW, balanceAfterUsd: balanceUsd }] });
    expect(frame.split("\n").map((line) => line.trim())).toContain(words);
    expect(frame).not.toMatch(/\$5\.00 (?:credit )?left/u);
  });

  it("reads the names with underscores, and keeps a type it does not know", async () => {
    const body = {
      org_id: "o1",
      plan: "pro",
      currency: "USD",
      balance_usd: 12,
      monthly_spend_usd: 3,
      transactions: [
        {
          id: "a",
          type: "refund",
          amount_usd: 1,
          balance_after_usd: 13,
          created_at: "2026-12-25T09:00:00Z",
        },
      ],
    };
    expect((await credits(body)).transactions).toEqual([
      {
        ...body.transactions[0],
        amountUsd: 1,
        balanceAfterUsd: 13,
        createdAt: "2026-12-25T09:00:00Z",
      },
    ]);
    expect(await card(body)).toMatch(
      /2026-12-25 09:00 {2}\+\$1\.00 {2}refund {2}\$13\.00 left/u,
    );
  });

  it("reads a number that was sent as text", async () => {
    expect(
      await card({
        ...CREDITS,
        balanceUsd: "12.5",
        monthlySpendUsd: "3",
        transactions: [{ ...ROW, amountUsd: "-0.25", balanceAfterUsd: "11.75" }],
      }),
    ).toMatch(/\$12\.50 credit left[\s\S]*\$3\.00 spent[\s\S]*-\$0\.25[\s\S]*\$11\.75 left/u);
  });

  it.each(
    Object.keys(ROW).flatMap((field) =>
      odd(ROW, field).map(([how, row]) => [field, how, row] as const),
    ),
  )("a transaction with %s %s", async (_field, _how, row) => {
    const frame = await card({ ...CREDITS, transactions: [null, 7, "words", [], row] });
    expect(frame).toContain("$12.00 credit left");
    expectReadable(frame);
  });

  it.each([null, [], "words", 7, {}, { data: null }, { error: "busy" }])(
    "an answer that is no credits at all: %j",
    async (body) => {
      await expect(credits(body)).rejects.toThrow(UNREADABLE);
    },
  );

  it("a page in the place of the answer", async () => {
    await expect(fetchGatewayCredits({ gatewayUrl: URL_, fetchImpl: page })).rejects.toThrow(
      UNREADABLE,
    );
  });
});

describe("the lists of models and tools with odd answers", () => {
  const MODEL = {
    id: "openai/gpt-5.4",
    provider: "openai",
    displayName: "GPT-5.4",
    contextWindow: 400000,
    pricing: { inputPerM: 2.5, outputPerM: 15 },
    capabilities: ["tools"],
    description: "A model",
  };
  const TOOL = {
    id: "github.search",
    name: "Search issues",
    connector: "github",
    category: "code",
    description: "Finds issues",
  };
  const models = (rows: unknown) =>
    fetchGatewayModels({ gatewayUrl: URL_, fetchImpl: answering({ data: rows }) });
  const tools = (rows: unknown) =>
    searchGatewayTools({ gatewayUrl: URL_, fetchImpl: answering({ tools: rows, total: "many" }) });

  it("keep what was sent well", async () => {
    expect(await models([MODEL])).toEqual([MODEL]);
    expect(await tools([TOOL])).toEqual({ total: 1, matched: 1, tools: [TOOL] });
  });

  it.each([
    ...Object.keys(MODEL).flatMap((field) =>
      odd(MODEL, field).map(([how, row]) => [field, how, row] as const),
    ),
    ["pricing", "one price", { ...MODEL, pricing: { inputPerM: 2.5 } }],
    ["pricing", "words for prices", { ...MODEL, pricing: { inputPerM: "free", outputPerM: null } }],
  ] as const)("a model with %s %s", async (_field, _how, row) => {
    const list = await models([null, 7, "words", row, { ...MODEL, id: "example/last" }]);
    const frame = plain(
      render(
        <GatewayModelPicker
          theme={defaultTuiTheme}
          models={list}
          currentModel="gpt-5.4"
          initialQuery="e"
          columns={118}
          connectedProviders={[]}
          onSelect={() => {}}
        />,
      ).lastFrame(),
    );
    expect(frame).toContain("example/last");
    expectReadable(frame);
  });

  it.each(
    Object.keys(TOOL).flatMap((field) =>
      odd(TOOL, field).map(([how, row]) => [field, how, row] as const),
    ),
  )("a tool with %s %s", async (_field, _how, row) => {
    const { tools: list, total } = await tools([
      null,
      7,
      "words",
      row,
      { ...TOOL, id: "last", name: "Last tool" },
    ]);
    const frame = plain(
      render(
        <ToolsExplorerOverlay
          theme={defaultTuiTheme}
          tools={list}
          totalCatalogCount={total}
          initialQuery="o"
          columns={118}
        />,
      ).lastFrame(),
    );
    expect(frame).toContain("Last tool");
    expectReadable(frame);
  });

  it.each([null, {}, "words", 7])("no list at all: %j", async (body) => {
    expect(await fetchGatewayModels({ gatewayUrl: URL_, fetchImpl: answering(body) })).toEqual([]);
    expect(await searchGatewayTools({ gatewayUrl: URL_, fetchImpl: answering(body) })).toEqual({
      total: 0,
      matched: 0,
      tools: [],
    });
  });
});

describe("omega credits with odd answers", () => {
  async function run(
    body: unknown,
    args: readonly string[] = [],
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-odd-credits-"));
    let stdout = "";
    let stderr = "";
    try {
      const code = await gatewayCreditsCommand(args, {
        stdout: { write: (chunk: string | Uint8Array) => ((stdout += chunk.toString()), true) },
        stderr: { write: (chunk: string | Uint8Array) => ((stderr += chunk.toString()), true) },
        env: { OMEGA_HOME: home, HOME: home, AGENTCC_API_KEY: "k", OMEGA_GATEWAY_URL: URL_ },
        fetchImpl: answering(body),
      } as Parameters<typeof gatewayCreditsCommand>[1]);
      return { code, stdout, stderr };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("prints what was sent and leaves the rest out", async () => {
    const { code, stdout } = await run({
      balanceUsd: 12,
      monthlySpendUsd: 3,
      transactions: [without(ROW, "balanceAfterUsd")],
    });
    expect(code).toBe(0);
    expect(stdout).toContain("  Balance       : $12.00 USD\n");
    expect(stdout).toContain("-$0.25  openai/gpt-5.4\n");
    expect(stdout).not.toMatch(/undefined|plan\)|bal /u);
  });

  it("prints a balance without a monthly spend, also with a limit", async () => {
    const { code, stdout } = await run({
      balanceUsd: 12,
      monthlyLimitUsd: 50,
      monthlyLimitSource: "workspace cap",
    });
    expect(code).toBe(0);
    expect(stdout).toContain(
      "  Balance       : $12.00 USD\n  Monthly limit : $50.00 (workspace cap)\n",
    );
  });

  it("ends with 1 and a plain sentence without a balance", async () => {
    expect(await run({ plan: "pro" })).toEqual({
      code: 1,
      stdout: "",
      stderr: `Credits check failed: ${UNREADABLE}\n`,
    });
  });

  it("--json keeps every other field of a transaction", async () => {
    const { stdout } = await run({ ...CREDITS, transactions: [{ ...ROW, region: "eu" }] }, [
      "--json",
    ]);
    expect(JSON.parse(stdout)).toEqual({ ...CREDITS, transactions: [{ ...ROW, region: "eu" }] });
  });
});

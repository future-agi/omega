// The SQL analyst tutorial: one test per step, each checking the step's Checkpoint output and what
// the step adds (the tool the model is offered, what the model reads back, what reaches the file).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { describeDatabase } from "./01-describe-the-database.ts";
import { main as step2 } from "./02-run-read-only-queries.ts";
import { MAX_ROWS, main as step3 } from "./03-guard-the-query-tool.ts";
import { main as step4 } from "./04-approve-every-write.ts";
import { main as step5 } from "./05-analyst.ts";
import { ANSWERS, EXCHANGES, QUESTION_5, SQL, main as checkpoint, runStep, scriptedTerminal } from "./checkpoint.ts";
import { createShop, main as createDefaultShop, openShop } from "./shop.ts";

const OPENAI = MODELS.openai;
const WHY = "The customer returned order 1003.";

function tempShop() {
  const dir = mkdtempSync(join(tmpdir(), "omega-sql-analyst-test-"));
  return { db: createShop(join(dir, "shop.sqlite")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function orderStatus(db: string, id: number) {
  const connection = new DatabaseSync(db, { readOnly: true });
  try {
    return connection.prepare("SELECT status FROM orders WHERE id = ?").get(id)?.status;
  } finally {
    connection.close();
  }
}

/** A test body with console.log silenced, for runs whose printed lines another test pins. */
const quietly = (run: () => Promise<void>) => async (t: TestContext) => {
  t.mock.method(console, "log", () => {});
  await run();
};

test("the shop database: three tables with the sample rows", () => {
  const { db, cleanup } = tempShop();
  try {
    const connection = new DatabaseSync(db, { readOnly: true });
    const counts = ["customers", "products", "orders"].map(
      (table) => connection.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n
    );
    connection.close();
    assert.deepEqual(counts, [4, 4, 8]);
    assert.equal(openShop(db), db, "openShop keeps an existing file");
  } finally {
    cleanup();
  }
});

test("shop.ts main creates .omega/shop.sqlite in the working directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-sql-analyst-cwd-"));
  const cwd = process.cwd();
  const log = t.mock.method(console, "log", () => {});
  try {
    process.chdir(dir);
    await createDefaultShop();
    assert.equal(existsSync(join(dir, ".omega", "shop.sqlite")), true);
    assert.deepEqual(log.mock.calls[0]!.arguments, ["created .omega/shop.sqlite"]);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("step 1: describe_database takes no arguments, only reads, and asks nobody", () => {
  const tool = describeDatabase("unused.sqlite");
  assert.deepEqual(tool.inputSchema, { type: "object", properties: {}, required: [], additionalProperties: false });
  assert.deepEqual(tool.annotations, { readOnly: true });
});

test("checkpoint 1: the model is offered describe_database and reads every table", async () => {
  const run = await runStep("1");
  try {
    assert.deepEqual(run.printed, ["describe_database ok", `answer: ${ANSWERS.describe}`]);
    assert.deepEqual(run.requests[0]!.view.tools, ["describe_database"]);
    assert.match(run.requests[0]!.view.system, /Look at its tables first\./);
    const tables = JSON.parse(run.requests[1]!.view.toolResults[0]!.output) as { table: string; definition: string; rows: number }[];
    assert.deepEqual(tables.map(({ table, rows }) => [table, rows]), [["customers", 4], ["products", 4], ["orders", 8]]);
    assert.match(tables[2]!.definition, /^CREATE TABLE orders/);
    assert.match(tables[2]!.definition, /CHECK \(status IN \('pending', 'shipped', 'refunded', 'cancelled'\)\)/);
  } finally {
    run.cleanup();
  }
});

test("checkpoint 2: run_query answers from the real rows", async () => {
  const run = await runStep("2");
  try {
    assert.deepEqual(run.printed, [
      "describe_database ok",
      "run_query ok",
      `  ${SQL.topCustomers}`,
      `answer: ${ANSWERS.topCustomers}`
    ]);
    assert.deepEqual(run.result.toolResults[1]!.content, {
      rows: [
        { name: "Grace Hopper", revenue: 427 },
        { name: "Ada Lovelace", revenue: 327 },
        { name: "Alan Turing", revenue: 285 }
      ]
    });
  } finally {
    run.cleanup();
  }
});

test("step 2: a write sent to run_query fails on the read-only connection", quietly(async () => {
  const { db, cleanup } = tempShop();
  try {
    const { result, requests } = await withReplay({
      exchanges: [
        replyExchange(OPENAI, { id: "01", toolCalls: [{ id: "call_01", name: "run_query", arguments: { sql: "DELETE FROM orders" } }] }),
        replyExchange(OPENAI, { id: "02", text: "I cannot delete orders." }, {
          toolResultIncludes: ['"error":"attempt to write a readonly database"']
        })
      ]
    }, () => step2(db));
    assert.equal(result.toolResults[0]!.ok, false);
    assert.equal(requests.length, 2);
    assert.equal(orderStatus(db, 1008), "cancelled", "no row was deleted");
  } finally {
    cleanup();
  }
}));

test("step 2: a blob becomes a placeholder, and an integer too large for a number fails the call", quietly(async () => {
  const { db, cleanup } = tempShop();
  const calls = [
    { id: "call_01", name: "run_query", arguments: { sql: "SELECT x'00ff' AS logo, 42 AS n" } },
    { id: "call_02", name: "run_query", arguments: { sql: "SELECT 9007199254740993 AS big" } }
  ];
  try {
    const { result } = await withReplay({
      exchanges: [
        replyExchange(OPENAI, { id: "01", toolCalls: calls }),
        replyExchange(OPENAI, { id: "02", text: "Done." }, { toolResultIncludes: ["too large to be represented"] })
      ]
    }, () => step2(db));
    assert.deepEqual(result.toolResults[0]!.content, { rows: [{ logo: "<blob>", n: 42 }] });
    assert.equal(result.toolResults[1]!.ok, false);
  } finally {
    cleanup();
  }
}));

test("checkpoint 3: a failed query comes back as advice, and the model recovers", async () => {
  const run = await runStep("3");
  try {
    assert.deepEqual(run.printed, [
      "run_query failed: no such column: product. Check the tables with describe_database, then retry.",
      `  ${SQL.wrongColumn}`,
      "describe_database ok",
      "run_query ok",
      `  ${SQL.topProduct}`,
      `answer: ${ANSWERS.topProduct}`
    ]);
    assert.deepEqual(run.requests[1]!.view.toolResults[0]!.output,
      '{"ok":false,"error":"no such column: product. Check the tables with describe_database, then retry."}');
  } finally {
    run.cleanup();
  }
});

test("step 3: non-reads are refused, and a result is cut at MAX_ROWS rows", quietly(async () => {
  const { db, cleanup } = tempShop();
  const manyRows = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 80) SELECT x FROM n";
  const calls = [
    { id: "call_01", name: "run_query", arguments: { sql: "DELETE FROM orders" } },
    { id: "call_02", name: "run_query", arguments: { sql: "WITH doomed AS (SELECT 1) DELETE FROM orders" } },
    { id: "call_03", name: "run_query", arguments: { sql: `${manyRows};` } }
  ];
  try {
    const { result } = await withReplay({
      exchanges: [
        replyExchange(OPENAI, { id: "01", toolCalls: calls }),
        replyExchange(OPENAI, { id: "02", text: "Done." })
      ]
    }, () => step3(db));
    const [plainDelete, disguisedDelete, many] = result.toolResults;
    assert.equal(plainDelete!.error, "run_query only reads. Send one SELECT statement.");
    assert.match(disguisedDelete!.error!, /^near "DELETE": syntax error\. Check the tables/);
    const content = many!.content as { rows: unknown[]; truncated: boolean };
    assert.equal(MAX_ROWS, 50);
    assert.equal(content.rows.length, MAX_ROWS);
    assert.equal(content.truncated, true);
    assert.equal(orderStatus(db, 1008), "cancelled", "no row was deleted");
  } finally {
    cleanup();
  }
}));

test("checkpoint 4: run_write waits for the terminal, then changes the file", async () => {
  const run = await runStep("4");
  try {
    assert.deepEqual(run.printed, [
      "run_write wants to change the shop database:",
      `  ${SQL.refund1003}`,
      `  why: ${WHY}`,
      "Approve? [y/N] y",
      "run_query ok",
      `  ${SQL.order1003}`,
      "run_write ok",
      `  ${SQL.refund1003}`,
      `answer: ${ANSWERS.refunded}`
    ]);
    assert.deepEqual(run.requests[0]!.view.tools, ["describe_database", "run_query", "run_write"]);
    assert.equal(orderStatus(run.db, 1003), "refunded");
  } finally {
    run.cleanup();
  }
});

test("step 4: only run_write is asked about, with the tool's reason", quietly(async () => {
  const { db, cleanup } = tempShop();
  const asked: ToolApprovalRequest[] = [];
  try {
    await withReplay({ exchanges: EXCHANGES["4"]! }, () =>
      step4(db, (request) => {
        asked.push(request);
        return { approved: true };
      })
    );
    assert.deepEqual(asked.map((request) => request.toolName), ["run_write"]);
    assert.equal(asked[0]!.reason, "Changes data in the shop database.");
    assert.deepEqual(asked[0]!.arguments, { sql: SQL.refund1003, why: WHY });
  } finally {
    cleanup();
  }
}));

test("step 4: any answer but y refuses the call; the model reads why and nothing changes", async () => {
  const { db, cleanup } = tempShop();
  let out = "";
  try {
    const exchanges = [
      ...EXCHANGES["4"]!.slice(0, 2),
      replyExchange(OPENAI, { id: "03", text: ANSWERS.declined }, {
        toolResultIncludes: ['{"approval":"rejected","reason":"The reviewer declined this change."}']
      })
    ];
    const { result } = await withReplay({ exchanges }, async () => {
      const log = console.log;
      console.log = () => {};
      try {
        return await step4(db, scriptedTerminal("n", (text) => { out += text; }));
      } finally {
        console.log = log;
      }
    });
    assert.match(out, /Approve\? \[y\/N\] n\n$/);
    assert.equal(result.toolResults[1]!.ok, false);
    assert.equal(result.toolResults[1]!.error, "The reviewer declined this change.");
    assert.equal(orderStatus(db, 1003), "shipped");
  } finally {
    cleanup();
  }
});

test("checkpoint 5: the finished analyst refunds after approval, then answers from the new data", async () => {
  const run = await runStep("5");
  try {
    assert.deepEqual(run.printed, [
      "run_write wants to change the shop database:",
      `  ${SQL.refund1003}`,
      `  why: ${WHY}`,
      "Approve? [y/N] y",
      "run_write ok",
      `  ${SQL.refund1003}`,
      "run_query ok",
      `  ${SQL.topProduct}`,
      `answer: ${ANSWERS.refundedAndTop}`
    ]);
    assert.ok(run.requests[0]!.view.messages.some((m) => m.role === "user" && m.text === QUESTION_5));
  } finally {
    run.cleanup();
  }
});

test("step 5: after 6 tool turns the analyst must answer with tools off", quietly(async () => {
  const { db, cleanup } = tempShop();
  const turns = [1, 2, 3, 4, 5, 6].map((n) =>
    replyExchange(OPENAI, { id: `0${n}`, toolCalls: [{ id: `call_${n}`, name: "run_query", arguments: { sql: SQL.order1003 } }] })
  );
  try {
    const { requests } = await withReplay({
      exchanges: [...turns, replyExchange(OPENAI, { id: "07", text: "Order 1003 is shipped." }, { body: { tool_choice: "none" } })]
    }, () => step5("What is the status of order 1003?", OPENAI, { db, approveTool: () => ({ approved: false }) }));
    assert.equal(requests.length, 7);
  } finally {
    cleanup();
  }
}));

test("step 5: the model is one string; the same analyst runs on Anthropic's wire format", quietly(async () => {
  const { db, cleanup } = tempShop();
  try {
    const { result, requests } = await withReplay({
      exchanges: [
        replyExchange(MODELS.anthropic, { id: "01", toolCalls: [{ id: "toolu_01", name: "run_query", arguments: { sql: SQL.topProduct } }] }),
        replyExchange(MODELS.anthropic, { id: "02", text: ANSWERS.topProduct }, { toolResultIncludes: ['"revenue":747'] })
      ]
    }, () => step5("Which product earns the most?", MODELS.anthropic, { db, approveTool: () => ({ approved: false }) }));
    assert.equal(requests[0]!.view.wire, "anthropic-messages");
    assert.equal(result.content, ANSWERS.topProduct);
  } finally {
    cleanup();
  }
}));

test("checkpoint.ts prints a step and refuses an unknown one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("1");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["describe_database ok", `answer: ${ANSWERS.describe}`]);
  await assert.rejects(checkpoint("9"), /No tutorial step 9/);
});

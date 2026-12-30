// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that step's file
// against recorded OpenAI replies, on a fresh copy of the shop database in a temporary directory,
// and prints what the step prints. Where a step asks for approval in the terminal, it answers "y"
// and prints the answer after the question. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { RunOutput } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, type ReplayExchange, replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-describe-the-database.ts";
import { main as step2 } from "./02-run-read-only-queries.ts";
import { main as step3 } from "./03-guard-the-query-tool.ts";
import { main as step4, terminalApproval } from "./04-approve-every-write.ts";
import { main as step5 } from "./05-analyst.ts";
import { createShop } from "./shop.ts";

const OPENAI = MODELS.openai;
const call = (id: string, name: string, args: Record<string, string> = {}) =>
  ({ id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });

export const SQL = {
  topCustomers: "SELECT c.name, SUM(o.quantity * p.price_usd) AS revenue FROM orders o " +
    "JOIN customers c ON c.id = o.customer_id JOIN products p ON p.id = o.product_id " +
    "WHERE o.status IN ('pending', 'shipped') GROUP BY c.id ORDER BY revenue DESC LIMIT 3",
  wrongColumn: "SELECT product, SUM(total_usd) AS revenue FROM orders GROUP BY product",
  topProduct: "SELECT p.name, SUM(o.quantity * p.price_usd) AS revenue FROM orders o " +
    "JOIN products p ON p.id = o.product_id WHERE o.status IN ('pending', 'shipped') " +
    "GROUP BY p.id ORDER BY revenue DESC LIMIT 1",
  order1003: "SELECT id, status FROM orders WHERE id = 1003",
  refund1003: "UPDATE orders SET status = 'refunded' WHERE id = 1003"
} as const;

export const ANSWERS = {
  describe: "The shop database has three tables: customers (4 rows), products (4 rows) and " +
    "orders (8 rows). Each order links a customer to a product, with a quantity, a status and a date.",
  topCustomers: "Grace Hopper leads with $427, then Ada Lovelace with $327 and Alan Turing with $285.",
  topProduct: "The espresso machine earns the most: $747 from three orders.",
  refunded: "Order 1003 is now marked refunded.",
  declined: "The reviewer declined the change, so order 1003 is still shipped.",
  refundedAndTop: "Order 1003 is refunded. The espresso machine still earns the most, with $498."
} as const;

const WHY = "The customer returned order 1003.";

/** The recorded model turns of each step, in the order the run asks for them. */
export const EXCHANGES: Readonly<Record<string, readonly ReplayExchange[]>> = {
  "1": [
    replyExchange(OPENAI, call("01", "describe_database"), {
      tools: ["describe_database"],
      userIncludes: ["What data is in the shop database?"]
    }),
    replyExchange(OPENAI, { id: "02", text: ANSWERS.describe }, { toolResultIncludes: ['"rows":8'] })
  ],
  "2": [
    replyExchange(OPENAI, call("01", "describe_database"), { tools: ["describe_database", "run_query"] }),
    replyExchange(OPENAI, call("02", "run_query", { sql: SQL.topCustomers }), {
      toolResultIncludes: ["CREATE TABLE orders"]
    }),
    replyExchange(OPENAI, { id: "03", text: ANSWERS.topCustomers }, {
      toolResultIncludes: ['{"name":"Grace Hopper","revenue":427}']
    })
  ],
  "3": [
    replyExchange(OPENAI, call("01", "run_query", { sql: SQL.wrongColumn })),
    replyExchange(OPENAI, call("02", "describe_database"), {
      toolResultIncludes: ["Check the tables with describe_database, then retry."]
    }),
    replyExchange(OPENAI, call("03", "run_query", { sql: SQL.topProduct })),
    replyExchange(OPENAI, { id: "04", text: ANSWERS.topProduct }, {
      toolResultIncludes: ['{"name":"Espresso machine","revenue":747}']
    })
  ],
  "4": [
    replyExchange(OPENAI, call("01", "run_query", { sql: SQL.order1003 }), {
      tools: ["describe_database", "run_query", "run_write"]
    }),
    replyExchange(OPENAI, call("02", "run_write", { sql: SQL.refund1003, why: WHY }), {
      toolResultIncludes: ['{"id":1003,"status":"shipped"}']
    }),
    replyExchange(OPENAI, { id: "03", text: ANSWERS.refunded }, { toolResultIncludes: ['"changes":1'] })
  ],
  "5": [
    replyExchange(OPENAI, call("01", "run_write", { sql: SQL.refund1003, why: WHY })),
    replyExchange(OPENAI, call("02", "run_query", { sql: SQL.topProduct }), {
      toolResultIncludes: ['"changes":1']
    }),
    replyExchange(OPENAI, { id: "03", text: ANSWERS.refundedAndTop }, {
      toolResultIncludes: ['{"name":"Espresso machine","revenue":498}']
    })
  ]
};

export const QUESTION_5 = "Order 1003 came back. Mark it refunded, then tell me which product earns the most.";

/** A terminal that types `answer` when asked, and echoes it after the question, as a person's terminal shows it. */
export function scriptedTerminal(answer: string, print: (text: string) => void) {
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    print(text.endsWith("[y/N] ") ? `${text}${answer}\n` : text);
  });
  return terminalApproval(Readable.from([`${answer}\n`]), output);
}

export interface StepRun {
  /** Everything the step printed, line by line. */
  readonly printed: string[];
  readonly result: RunOutput;
  readonly requests: readonly RecordedRequest[];
  /** The database file the step ran on, kept until `cleanup()`. */
  readonly db: string;
  cleanup(): void;
}

/** Run one step against its recorded replies, answering the terminal with `answer`. */
export async function runStep(step: string, answer = "y"): Promise<StepRun> {
  const exchanges = EXCHANGES[step];
  if (exchanges === undefined) {
    throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(EXCHANGES).join(", ")}.`);
  }
  const dir = mkdtempSync(join(tmpdir(), "omega-sql-analyst-"));
  const db = createShop(join(dir, "shop.sqlite"));
  let out = "";
  const approveTool = scriptedTerminal(answer, (text) => { out += text; });
  const log = console.log;
  console.log = (...args: unknown[]) => { out += `${args.join(" ")}\n`; };
  try {
    const run = {
      "1": () => step1(db),
      "2": () => step2(db),
      "3": () => step3(db),
      "4": () => step4(db, approveTool),
      "5": () => step5(QUESTION_5, OPENAI, { db, approveTool })
    }[step]!;
    const { result, requests } = await withReplay({ exchanges }, run);
    return {
      printed: out.trimEnd().split("\n"),
      result,
      requests,
      db,
      cleanup: () => rmSync(dir, { recursive: true, force: true })
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    console.log = log;
  }
}

export async function main(step = process.argv[2] ?? "1") {
  const run = await runStep(step);
  run.cleanup();
  for (const line of run.printed) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();

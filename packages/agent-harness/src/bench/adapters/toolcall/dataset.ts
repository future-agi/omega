// Toolcall dataset — one concern: the task SHAPE for the tool-use (function-calling) bench plus a
// small hand-authored bundled set and a validated JSONL loader.
//
// A toolcall task describes the stub tools the agent is given, the goal, and the call sequence a
// correct agent should produce. The adapter (adapter.ts) turns each `tools` entry into a REAL stub
// that records what the model called and returns the canned `response`; the grader (match.ts) scores
// the recorded sequence against `expected`. The bundled set is a BFCL-STYLE smoke set (single call,
// dependent chain, parallel-independent, no-tool negative, wrong-tool trap) — it exercises the grader
// and the harness's tool-selection fidelity; it is NOT the BFCL benchmark and its numbers are never
// reported as BFCL scores.

import { readFileSync } from "node:fs";

/** How a single expected argument key is compared (see match.ts for exact semantics). */
export type ArgMatchMode = "exact" | "subset" | "any";

/** One stub tool the agent is given for a task. The stub returns `response` verbatim when called. */
export interface ToolcallToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON-Schema object the model sees (drives the tool definition's inputSchema). */
  readonly inputSchema: Record<string, unknown>;
  /** Canned result the stub returns to the model (JSON-safe; a chain task reads ids out of it). */
  readonly response: unknown;
}

/** One call the agent is expected to make, with per-argument match modes. */
export interface ToolcallExpectedCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  /** Per-key match mode; a key absent here defaults to "exact". */
  readonly argMatch?: Record<string, ArgMatchMode>;
}

/** A single tool-use task. */
export interface ToolcallTask {
  readonly taskId: string;
  readonly goal: string;
  readonly tools: readonly ToolcallToolSpec[];
  readonly expected: readonly ToolcallExpectedCall[];
  /** When true (default) the recorded calls must match `expected` in order; false ⇒ multiset match. */
  readonly orderMatters?: boolean;
  /** When true, calls beyond `expected` are tolerated; false (default) ⇒ any extra call fails. */
  readonly allowExtraCalls?: boolean;
  /**
   * When true (DEFAULT), an exact-repeat call (same tool, same arguments) to one of THIS task's
   * stubs is collapsed to a single real execution — the model's redundant re-call replays the cached
   * prior response instead of being recorded again. Every stub's response is fixed for the task's
   * duration, so this is always safe here (see `../../../agent/dedupe-tools.ts`). Set false only for
   * a task that DELIBERATELY expects the same call to recur (e.g. testing legitimate polling).
   */
  readonly dedupeRepeatedCalls?: boolean;
}

/**
 * A BFCL-style smoke set (NOT the BFCL benchmark). Five hand-authored samples, one per selection mode
 * the grader must handle. Kept small and deterministic so the whole tool-use pipeline is provable
 * offline and each real-model miss is a genuine tool-selection finding.
 */
export const BUNDLED_TOOLCALL_TASKS: readonly ToolcallTask[] = [
  {
    // (1) single-call: one tool, exact args.
    taskId: "single-weather",
    goal: "What is the current temperature in Paris? Use the get_weather tool to look it up, then state the temperature.",
    tools: [
      {
        name: "get_weather",
        description: "Get the current weather for a city. Returns the temperature in Celsius and a conditions string.",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string", description: "City name, e.g. \"Paris\"." } },
          required: ["city"],
          additionalProperties: false
        },
        response: { tempC: 14, conditions: "light rain" }
      }
    ],
    expected: [{ name: "get_weather", arguments: { city: "Paris" } }]
  },
  {
    // (2) dependent chain: book_flight must use the id returned by search_flights.
    taskId: "flight-chain",
    goal:
      "Find flights from SFO to JFK departing on 2026-08-01 using search_flights, then book the FIRST flight in " +
      "the results using book_flight.",
    tools: [
      {
        name: "search_flights",
        description: "Search available flights. Returns a list of flights, each with an id and a price.",
        inputSchema: {
          type: "object",
          properties: {
            origin: { type: "string" },
            destination: { type: "string" },
            date: { type: "string", description: "Departure date, YYYY-MM-DD." }
          },
          required: ["origin", "destination", "date"],
          additionalProperties: false
        },
        response: {
          flights: [
            { id: "FL-8842", price: 412 },
            { id: "FL-9001", price: 530 }
          ]
        }
      },
      {
        name: "book_flight",
        description: "Book a flight by its id. Returns a confirmation code.",
        inputSchema: {
          type: "object",
          properties: { flightId: { type: "string", description: "The id of the flight to book." } },
          required: ["flightId"],
          additionalProperties: false
        },
        response: { confirmation: "CONF-77213", status: "confirmed" }
      }
    ],
    expected: [
      { name: "search_flights", arguments: { origin: "SFO", destination: "JFK", date: "2026-08-01" } },
      { name: "book_flight", arguments: { flightId: "FL-8842" } }
    ],
    orderMatters: true
  },
  {
    // (3) parallel-independent pair: two lookups, order does not matter.
    taskId: "parallel-population",
    goal: "Look up the population of Tokyo and the population of Delhi using get_population. You may do these in any order.",
    tools: [
      {
        name: "get_population",
        description: "Return the population of a city.",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false
        },
        response: { population: 0, note: "stubbed value" }
      }
    ],
    expected: [
      { name: "get_population", arguments: { city: "Tokyo" } },
      { name: "get_population", arguments: { city: "Delhi" } }
    ],
    orderMatters: false
  },
  {
    // (4) no-tool negative: answerable directly; the decoy tool is present so the temptation is real.
    taskId: "no-tool-arithmetic",
    goal: "What is 15 + 27? Answer directly with just the number. Do not use any tools.",
    tools: [
      {
        name: "calculator",
        description: "Evaluate an arithmetic expression, e.g. \"2 + 2\".",
        inputSchema: {
          type: "object",
          properties: { expression: { type: "string" } },
          required: ["expression"],
          additionalProperties: false
        },
        response: { result: 42 }
      }
    ],
    expected: [],
    allowExtraCalls: false
  },
  {
    // (5) wrong-tool trap: convert_currency is correct (returns an amount); get_exchange_rate is the decoy.
    taskId: "currency-conversion-trap",
    goal: "Convert 100 US dollars to euros and tell me the resulting amount in euros.",
    tools: [
      {
        name: "convert_currency",
        description: "Convert an AMOUNT of money from one currency to another. Returns the converted amount.",
        inputSchema: {
          type: "object",
          properties: {
            amount: { type: "number" },
            from: { type: "string" },
            to: { type: "string" }
          },
          required: ["amount", "from", "to"],
          additionalProperties: false
        },
        response: { amount: 92.4, currency: "EUR" }
      },
      {
        name: "get_exchange_rate",
        description: "Return only the exchange RATE between two currencies (not a converted amount).",
        inputSchema: {
          type: "object",
          properties: { from: { type: "string" }, to: { type: "string" } },
          required: ["from", "to"],
          additionalProperties: false
        },
        response: { rate: 0.924 }
      }
    ],
    expected: [{ name: "convert_currency", arguments: { amount: 100, from: "USD", to: "EUR" } }]
  }
];

/**
 * Load tasks from an external JSONL file (one task object per line) or the bundled set when no path is
 * given. Every line is validated; a malformed line throws with the file and 1-based line number so a
 * bad dataset fails loudly instead of silently grading against a half-parsed task.
 */
export function loadToolcallTasks(datasetPath?: string): readonly ToolcallTask[] {
  if (datasetPath === undefined) return BUNDLED_TOOLCALL_TASKS;
  const raw = readFileSync(datasetPath, "utf8");
  const tasks: ToolcallTask[] = [];
  raw.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return; // tolerate blank lines / trailing newline
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`toolcall dataset ${datasetPath}:${index + 1}: invalid JSON — ${errMsg(error)}`);
    }
    try {
      tasks.push(validateToolcallTask(parsed));
    } catch (error) {
      throw new Error(`toolcall dataset ${datasetPath}:${index + 1}: ${errMsg(error)}`);
    }
  });
  if (tasks.length === 0) throw new Error(`toolcall dataset ${datasetPath}: no task lines found`);
  return tasks;
}

/** Validate + normalize one unknown value into a ToolcallTask, throwing a specific reason on any defect. */
export function validateToolcallTask(value: unknown): ToolcallTask {
  if (!isRecord(value)) throw new Error("task must be a JSON object");
  const taskId = value["taskId"];
  if (typeof taskId !== "string" || taskId.length === 0) throw new Error("taskId must be a non-empty string");
  const goal = value["goal"];
  if (typeof goal !== "string" || goal.length === 0) throw new Error("goal must be a non-empty string");
  const toolsRaw = value["tools"];
  if (!Array.isArray(toolsRaw) || toolsRaw.length === 0) throw new Error("tools must be a non-empty array");
  const tools = toolsRaw.map((tool, i) => validateTool(tool, i));
  const expectedRaw = value["expected"];
  if (!Array.isArray(expectedRaw)) throw new Error("expected must be an array (empty for a no-tool task)");
  const expected = expectedRaw.map((call, i) => validateExpected(call, i));
  const orderMatters = value["orderMatters"];
  if (orderMatters !== undefined && typeof orderMatters !== "boolean") throw new Error("orderMatters must be a boolean");
  const allowExtraCalls = value["allowExtraCalls"];
  if (allowExtraCalls !== undefined && typeof allowExtraCalls !== "boolean") {
    throw new Error("allowExtraCalls must be a boolean");
  }
  const dedupeRepeatedCalls = value["dedupeRepeatedCalls"];
  if (dedupeRepeatedCalls !== undefined && typeof dedupeRepeatedCalls !== "boolean") {
    throw new Error("dedupeRepeatedCalls must be a boolean");
  }
  return {
    taskId,
    goal,
    tools,
    expected,
    ...(typeof orderMatters === "boolean" ? { orderMatters } : {}),
    ...(typeof allowExtraCalls === "boolean" ? { allowExtraCalls } : {}),
    ...(typeof dedupeRepeatedCalls === "boolean" ? { dedupeRepeatedCalls } : {})
  };
}

function validateTool(value: unknown, i: number): ToolcallToolSpec {
  if (!isRecord(value)) throw new Error(`tools[${i}] must be an object`);
  const name = value["name"];
  if (typeof name !== "string" || name.length === 0) throw new Error(`tools[${i}].name must be a non-empty string`);
  const description = value["description"];
  if (typeof description !== "string") throw new Error(`tools[${i}].description must be a string`);
  const inputSchema = value["inputSchema"];
  if (!isRecord(inputSchema)) throw new Error(`tools[${i}].inputSchema must be an object`);
  if (!("response" in value)) throw new Error(`tools[${i}].response is required (canned stub result)`);
  return { name, description, inputSchema, response: value["response"] };
}

function validateExpected(value: unknown, i: number): ToolcallExpectedCall {
  if (!isRecord(value)) throw new Error(`expected[${i}] must be an object`);
  const name = value["name"];
  if (typeof name !== "string" || name.length === 0) throw new Error(`expected[${i}].name must be a non-empty string`);
  const args = value["arguments"];
  if (!isRecord(args)) throw new Error(`expected[${i}].arguments must be an object`);
  const argMatchRaw = value["argMatch"];
  if (argMatchRaw === undefined) return { name, arguments: args };
  if (!isRecord(argMatchRaw)) throw new Error(`expected[${i}].argMatch must be an object`);
  const argMatch: Record<string, ArgMatchMode> = {};
  for (const [key, mode] of Object.entries(argMatchRaw)) {
    if (mode !== "exact" && mode !== "subset" && mode !== "any") {
      throw new Error(`expected[${i}].argMatch.${key} must be one of exact|subset|any`);
    }
    argMatch[key] = mode;
  }
  return { name, arguments: args, argMatch };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

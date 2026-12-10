import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  redactSecretsInText,
  type AgentSpec
} from "@omega/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";

const held = vi.hoisted(() => ({ values: [] as string[] }));
vi.mock("../connect/known-secret-values.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connect/known-secret-values.js")>(),
  knownSecretValues: async () => held.values
}));
beforeEach(() => { held.values = []; });

// Synthetic, non-usable fixtures. Construct all needles away from assertion frames.
const chars = (...codes: number[]): string => String.fromCharCode(...codes);
const DASHES = chars(45).repeat(5);
const KEY_LABEL = chars(80, 82, 73, 86, 65, 84, 69, 32, 75, 69, 89);
const BEGIN = `${DASHES}${chars(66, 69, 71, 73, 78)} ${KEY_LABEL}${DASHES}`;
const END = `${DASHES}${chars(69, 78, 68)} ${KEY_LABEL}${DASHES}`;
const BODY = chars(81, 85, 74, 68, 114, 101, 100, 97, 99, 116, 101, 100, 82, 65, 61, 61);
const ORDINARY_BODY = chars(65, 98, 67, 100, 49, 50, 51, 52, 69, 102, 71, 104, 53, 54, 55, 56);
const LINE_FEED = chars(10);
const ESCAPED_LINE_FEED = chars(92, 110);
const TOKEN_BODY = chars(65, 98, 67, 100, 49, 50, 51, 52).repeat(6);
const HEX_BODY = chars(97, 98, 99, 100, 49, 50, 51, 52).repeat(6);
const UPPER_BODY = chars(65, 66, 67, 68, 49, 50, 51, 52).repeat(6);
const HELD_VALUE = chars(81, 55, 122, 50, 82, 56, 107, 51, 83, 57, 109, 52, 84, 54, 118, 53);
const pem = (body: string, separator = LINE_FEED): string => [BEGIN, body, END].join(separator);
const windows = (body: string): string[] => Array.from({ length: Math.max(0, body.length - 7) }, (_, i) => body.slice(i, i + 8));
const agent: AgentSpec = { id: "fixture-agent", name: "Fixture", instructions: "fixture", model: "fixture-model", tools: [] };

async function checkpoint(text: string) {
  const sessionStore = new InMemoryDurableRunStore();
  const session = await sessionStore.create({ agent, input: { input: "fixture" } });
  const memory = new InMemoryMemoryStore();
  const put = vi.spyOn(memory, "put");
  const result = await checkpointCompletedTurn({
    history: [], sessionStore, sessionRecordId: session.id, memory,
    agentId: agent.id, projectId: "fixture-project", sessionId: "fixture-session", runId: "fixture-run",
    transcriptUserContent: "fixture transcript", userInputForMemory: text, assistantContent: "fixture answer"
  });
  const records = await memory.list("workspace");
  return {
    content: put.mock.calls[0]?.[0].content ?? "",
    persisted: records[0]?.content ?? "",
    written: result.memoryRecorded && !result.memorySkipped && put.mock.calls.length === 1 && records.length === 1
  };
}

const keyCases = [
  { id: "K1", body: BODY, text: JSON.stringify({ note: pem(BODY), echo: BODY }) },
  { id: "K2", body: BODY, text: JSON.stringify({ note: pem(BODY, ESCAPED_LINE_FEED), echo: BODY }) },
  { id: "K3", body: ORDINARY_BODY, text: JSON.stringify({ note: pem(ORDINARY_BODY), echo: ORDINARY_BODY }) },
  { id: "K4", body: ORDINARY_BODY, text: JSON.stringify({ note: pem(ORDINARY_BODY, ESCAPED_LINE_FEED), echo: ORDINARY_BODY }) },
  { id: "K5", body: ORDINARY_BODY, text: JSON.stringify({ note: [BEGIN, ORDINARY_BODY].join(LINE_FEED) }) },
  { id: "K6", body: BODY, text: JSON.stringify(JSON.stringify({ note: pem(BODY), echo: BODY })) }
];

describe("TC1", () => {
  it.each(keyCases)("$id", async ({ id, text, body }) => {
    const result = await checkpoint(text);
    const withheld = windows(body).every((needle) => !result.content.includes(needle) && !result.persisted.includes(needle));
    // An unterminated header still triggers the store write gate, independently of body masking.
    const expectedWrite = id === "K5" ? !result.written : result.written;
    expect(expectedWrite, "case TC1 checkpoint write policy preserved").toBe(true);
    expect(withheld, "case TC1 key body withheld").toBe(true);
  });
});

// One case for every shared provider-shape family, including the shorter text-only forms.
const shapeCases = [
  { id: "P1", prefix: chars(115, 107, 45), body: TOKEN_BODY },
  { id: "P2", prefix: chars(103, 104, 112, 95), body: TOKEN_BODY },
  { id: "P3", prefix: chars(103, 105, 116, 104, 117, 98, 95, 112, 97, 116, 95), body: TOKEN_BODY },
  { id: "P4", prefix: chars(115, 107, 95, 108, 105, 118, 101, 95), body: TOKEN_BODY },
  { id: "P5", prefix: chars(114, 107, 95, 108, 105, 118, 101, 95), body: TOKEN_BODY },
  { id: "P6", prefix: chars(119, 104, 115, 101, 99, 95), body: TOKEN_BODY },
  { id: "P7", prefix: chars(65, 75, 73, 65), body: UPPER_BODY.slice(0, 16) },
  { id: "P8", prefix: chars(65, 83, 73, 65), body: UPPER_BODY.slice(0, 16) },
  { id: "P9", prefix: chars(104, 102, 95), body: TOKEN_BODY },
  { id: "P10", prefix: chars(120, 111, 120, 98, 45), body: TOKEN_BODY },
  { id: "P11", prefix: chars(65, 73, 122, 97), body: TOKEN_BODY.slice(0, 35) },
  { id: "P12", prefix: chars(103, 115, 107, 95), body: TOKEN_BODY },
  { id: "P13", prefix: chars(120, 97, 105, 45), body: TOKEN_BODY },
  { id: "P14", prefix: chars(102, 119, 95), body: TOKEN_BODY },
  { id: "P15", prefix: chars(116, 103, 112, 95, 118, 49, 95), body: TOKEN_BODY },
  { id: "P16", prefix: chars(65, 66, 83, 75), body: TOKEN_BODY },
  { id: "P17", prefix: chars(116, 118, 108, 121, 45), body: TOKEN_BODY },
  { id: "P18", prefix: chars(112, 99, 115, 107, 95), body: TOKEN_BODY },
  { id: "P19", prefix: chars(101, 50, 98, 95), body: HEX_BODY },
  { id: "P20", prefix: chars(100, 116, 110, 95), body: HEX_BODY },
  { id: "P21", prefix: chars(104, 102, 95), body: TOKEN_BODY.slice(0, 16) },
  { id: "P22", prefix: chars(103, 104, 111, 95), body: TOKEN_BODY.slice(0, 20) },
  { id: "P23", prefix: chars(115, 107, 45), body: TOKEN_BODY.slice(0, 17) }
].map(({ id, prefix, body }) => ({ id, text: `before ${prefix}${body} after`, needle: prefix + body, values: [] as string[] }));
const JWT_PREFIX = chars(101, 121, 74);
const JWT_VALUE = [JWT_PREFIX + TOKEN_BODY, JWT_PREFIX + TOKEN_BODY, TOKEN_BODY].join(chars(46));
const textCases = [
  { id: "P24", text: `before ${JWT_VALUE} after`, needle: JWT_VALUE },
  { id: "P25", text: `https://fixture:${HELD_VALUE}@example.invalid/path`, needle: HELD_VALUE },
  { id: "P26", text: `Authorization: Bearer ${HELD_VALUE}`, needle: HELD_VALUE },
  { id: "P27", text: `Authorization: Basic ${HELD_VALUE}`, needle: HELD_VALUE },
  { id: "P28", text: `token=${HELD_VALUE}`, needle: HELD_VALUE },
  { id: "P29", text: `https://example.invalid/?key=${HELD_VALUE}`, needle: HELD_VALUE },
  { id: "P30", text: `passphrase=${HELD_VALUE}; done`, needle: HELD_VALUE },
  { id: "P31", text: JSON.stringify({ client_secret: HELD_VALUE }), needle: HELD_VALUE },
  { id: "P32", text: `--password ${HELD_VALUE}`, needle: HELD_VALUE },
  { id: "P33", text: pem(ORDINARY_BODY), needle: ORDINARY_BODY },
  { id: "P34", text: [pem(ORDINARY_BODY), ORDINARY_BODY].join(" "), needle: ORDINARY_BODY }
].map((entry) => ({ ...entry, values: [] as string[] }));
const parityCases = [...shapeCases, ...textCases,
  { id: "P35", text: `before ${HELD_VALUE} after`, needle: HELD_VALUE, values: [HELD_VALUE] },
  { id: "P36", text: JSON.stringify({ note: pem(ORDINARY_BODY), echo: ORDINARY_BODY }), needle: ORDINARY_BODY, values: [BEGIN] }
];

describe("TC2", () => {
  it.each(parityCases)("$id", async ({ text, needle, values }) => {
    held.values = values;
    const baseline = redactSecretsInText(text, { values });
    const result = await checkpoint(text);
    const baselineWithheld = baseline !== text && !baseline.includes(needle);
    const parity = result.content === baseline && result.persisted === baseline;
    const withheld = !result.content.includes(needle) && !result.persisted.includes(needle);
    expect(baselineWithheld, "case TC2 baseline masks fixture").toBe(true);
    expect(result.written, "case TC2 checkpoint content written").toBe(true);
    expect(parity, "case TC2 existing masking preserved").toBe(true);
    expect(withheld, "case TC2 fixture withheld").toBe(true);
  });
});

const benignCases = [
  { id: "B1", text: "Remember to use concise summaries." },
  { id: "B2", text: JSON.stringify({ note: "ordinary prose", count: 7, active: true }) },
  { id: "B3", text: 'A quote " and a backslash \\ and\na new line.' },
  { id: "B4", text: "" },
  { id: "B5", text: 'Not quite JSON: {"note":' }
];
describe("TC3", () => {
  it.each(benignCases)("$id", async ({ text }) => {
    const result = await checkpoint(text);
    const unchanged = result.content === text && result.persisted === text;
    expect(result.written, "case TC3 checkpoint content written").toBe(true);
    expect(unchanged, "case TC3 benign content unchanged").toBe(true);
  });
});

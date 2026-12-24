import { readMemoryStoreText } from "../memory-store-reader.test-helper.js";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  maskedMemoryWrite,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RunOutput
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";

import { chatCommand } from "../chat-command.js";
import { createChatMemoryTools } from "./memory-tools.js";

/**
 * `omega chat` says when a turn's memory writes were masked (lead ruling 193 (1), the -b verify's LOW-3).
 *
 * Chat writes the user's messages to memory (`chatMemoryPolicy`), and the write gate masks personal data in them by
 * default. At c321bea44 nothing in the CLI read the run's `memoriesMasked`, so the user was never told. Now line mode
 * prints one line after the reply, with the kinds and the number of writes and never a value, and each `--json` turn
 * record carries `memoriesMasked`. These cases drive the line-mode loop in process with a scripted model;
 * `memory-masked-notice.process.test.ts` runs the built CLI.
 *
 * The line counts every masked write of the turn (the R1-memory-c verify's HIGH-1). At 2ac5a1da1 it read only the run's
 * `memoriesMasked`, so it left out the writes the chat makes itself: the project note of each turn
 * (`checkpointCompletedTurn`, "in 1 write" where the store held 2 masked records), the facts the model stores with the
 * chat's `remember` tool (no line at all), and a convention a correction teaches. Each case checks the count against the
 * masked records in the store.
 */

const EMAIL = "ada.lovelace@example.com";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
const MASKED_MESSAGE = `Bill ${EMAIL}, card ${CARD}.`;
const NOTICE = "memory: masked pii.email, pii.credit-card in 2 writes";
const FACT = `The user's billing contact is ${EMAIL}`;
const EXTRACTOR = JSON.stringify({ deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: [] });

const scratch = mkdtempSync(path.join(tmpdir(), "omega-chat-masked-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A scripted model (no model call): a fixed reply, and a passing verdict for the chat's own checks. */
class ScriptedProvider implements ModelProvider {
  readonly id: string = "fixture-masked";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  protected side(request: ModelRequest): string | undefined {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    const extractor = request.messages.some((m) => typeof m.content === "string" && m.content.toLowerCase().includes("verification-contract extractor"));
    return extractor ? EXTRACTOR : undefined;
  }
  protected answer(request: ModelRequest): ModelResponse {
    return { content: this.side(request) ?? this.reply };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    if (this.side(request) === undefined && typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** The scripted model calls the chat's own `remember` tool once with `fact`, then replies `Saved.`. */
class RememberProvider extends ScriptedProvider {
  override readonly id = "fixture-remember";
  constructor(private readonly fact: string) {
    super("Saved.");
  }
  protected override answer(request: ModelRequest): ModelResponse {
    const side = this.side(request);
    if (side !== undefined) return { content: side };
    const called = request.messages.some((message) => message.role === "tool");
    return !called && (request.tools ?? []).some((tool) => tool.name === "remember")
      ? { content: "", toolCalls: [{ id: "call-remember", name: "remember", arguments: { fact: this.fact } }] }
      : { content: "Saved." };
  }
}

async function chatOnce(
  prompt: string,
  extra: readonly string[] = [],
  backend: readonly string[] = ["--backend", "ollama", "--model", "qwen2.5:3b"],
  provider: ModelProvider = new ScriptedProvider("Noted.")
): Promise<{ code: number; text: string; memory: MemoryStore; brainDir: string }> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const memory = new InMemoryMemoryStore();
  const chunks: string[] = [];
  const code = await chatCommand([...extra, ...backend, prompt], {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1"
    },
    workspace,
    memory,
    sessionStore: new InMemoryDurableRunStore(),
    ...(backend.includes("echo") ? {} : { provider })
  });
  return { code, text: chunks.join(""), memory, brainDir: path.join(home, "brain") };
}

const noticeLines = (text: string) => text.split("\n").filter((line) => line.includes("memory: masked"));

/** The records in `memory` whose write was masked, read from the records themselves (`maskedMemoryWrite`). */
async function maskedRecords(memory: MemoryStore) {
  return (await memory.list()).filter((record) => maskedMemoryWrite(record) !== undefined);
}

/** The `n` of the line's "in <n> write(s)". */
function noticeCount(line: string | undefined): number | undefined {
  const match = line === undefined ? null : / in (\d+) writes?$/.exec(line);
  return match === null ? undefined : Number(match[1]);
}

function turnRecord(text: string): Record<string, unknown> | undefined {
  return text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((record) => typeof record.turn === "number" && "runId" in record);
}

/** Every file under `dir`, read as text (the society brain's files). */
function filesUnder(dir: string): string {
  if (!existsSync(dir)) return "";
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => path.join(dir, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

type StorePath = readonly (string | number)[];
type GeneratedStoreField = {
  readonly path: StorePath;
  readonly grammar: RegExp;
  readonly example: string;
  readonly iso?: boolean;
  readonly nullable?: boolean;
};

const COLLISION_UUID = "00000000-0000-4111-8000-000000000001";
const uuidGrammar = (prefix: string) => new RegExp(`^${prefix}[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`);
const isoGrammar = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const workspaceGrammar = /^ws-[A-Za-z0-9]{6}$/;
const isoExample = "4111-01-02T03:04:05.006Z";

// Census for this fresh echo chat, not arbitrary imported stores. memory/internal/id.ts generates
// mem_/memop_ UUIDv4s and nowIso(); core/id.ts generates run_ UUIDv4s. CLI session-runtime.ts uses
// identifiers.ts for chat- UUIDv4s. agent-runtime.ts takes this fixture's mkdtemp ws- basename.
// memory.ts:memoryRecordToAuditJson copies record fields into record.put.after and omegaAuditAxes.
// No digest or numeric epoch field is emitted by this three-put flow; neither gets an exemption.
const recordGeneratedFields: readonly GeneratedStoreField[] = [
  { path: ["id"], grammar: uuidGrammar("mem_"), example: `mem_${COLLISION_UUID}` },
  { path: ["createdAt"], grammar: isoGrammar, example: isoExample, iso: true },
  { path: ["updatedAt"], grammar: isoGrammar, example: isoExample, iso: true },
  { path: ["sessionId"], grammar: uuidGrammar("chat-"), example: `chat-${COLLISION_UUID}` },
  { path: ["workspaceId"], grammar: workspaceGrammar, example: "ws-4111ab" },
  { path: ["metadata", "runId"], grammar: uuidGrammar("run_"), example: `run_${COLLISION_UUID}` },
  { path: ["metadata", "sessionId"], grammar: uuidGrammar("chat-"), example: `chat-${COLLISION_UUID}` },
  { path: ["metadata", "projectId"], grammar: workspaceGrammar, example: "ws-4111ab" }
];
const generatedStoreFields: readonly GeneratedStoreField[] = [
  { path: ["operations", 0, "id"], grammar: uuidGrammar("memop_"), example: `memop_${COLLISION_UUID}` },
  { path: ["operations", 0, "createdAt"], grammar: isoGrammar, example: isoExample, iso: true },
  { path: ["operations", 0, "memoryId"], grammar: uuidGrammar("mem_"), example: `mem_${COLLISION_UUID}` },
  ...([["records", 0], ["operations", 0, "after"]] as const).flatMap((base) =>
    recordGeneratedFields.map((field) => ({ ...field, path: [...base, ...field.path] }))),
  { path: ["operations", 0, "after", "omegaAuditAxes", "sessionId"], grammar: uuidGrammar("chat-"), example: `chat-${COLLISION_UUID}`, nullable: true },
  { path: ["operations", 0, "after", "omegaAuditAxes", "workspaceId"], grammar: workspaceGrammar, example: "ws-4111ab" }
];

/** Exempt only a censused path AND its exact generated grammar; no object or key is skipped. */
function expectNoMaskedValuePrefix(file: string, prefix: string): void {
  const visit = (value: unknown, trail: StorePath): void => {
    // Numeric segments denote array positions, not string keys such as "0" or "records.0.id".
    const generated = generatedStoreFields.find((field) => field.path.length === trail.length &&
      field.path.every((part, index) => typeof part === "number" ? typeof trail[index] === "number" : part === trail[index]));
    if (generated !== undefined) {
      if (generated.nullable === true && value === null) return; // writer-owned known-absent audit axis
      const location = `generated store field ${JSON.stringify(trail)}`;
      expect(typeof value, location).toBe("string");
      const text = value as string;
      // Comparing the entire match also rejects a final newline, which JS regex `$` alone permits.
      expect(generated.grammar.exec(text)?.[0], location).toBe(text);
      if (generated.iso === true) {
        expect(Number.isFinite(Date.parse(text)), location).toBe(true);
        expect(new Date(text).toISOString(), location).toBe(text);
      }
      return;
    }
    if (Array.isArray(value)) value.forEach((entry, index) => visit(entry, [...trail, index]));
    else if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        expect(key, `store key under ${JSON.stringify(trail)}`).not.toContain(prefix);
        visit(entry, [...trail, key]);
      }
    } else if (typeof value === "string" || typeof value === "number") {
      expect(String(value), `store leaf ${JSON.stringify(trail)}`).not.toContain(prefix);
    }
  };
  visit(JSON.parse(file), []);
}

/** A minimal JSON document at an exact path, for exercising each census rule independently. */
function storeWithLeaf(trail: StorePath, value: unknown): unknown {
  const [part, ...rest] = trail;
  if (part === undefined) return value;
  return typeof part === "number" ? [storeWithLeaf(rest, value)] : { [part]: storeWithLeaf(rest, value) };
}

const collisionStore = (record: unknown = { content: "masked" }) => ({
  version: 2, records: [record], blocks: [], links: [], operations: [{ id: `memop_${COLLISION_UUID}` }]
});

describe("structured masked-prefix controls", () => {
  it("accepts a store whose only card prefix is in a valid generated operation id", () => {
    const file = JSON.stringify(collisionStore());
    expect(file.match(/4111/g)).toHaveLength(1);
    expect(() => expectNoMaskedValuePrefix(file, "4111")).not.toThrow();
  });

  it.each([
    { label: "record content", record: { content: "4111 1111" } },
    { label: "tag array", record: { tags: ["4111 1111"] } },
    { label: "numeric leaf", record: { metadata: { count: 4111 } } },
    { label: "nested numeric array", record: { metadata: { counts: [4111] } } },
    { label: "object key", record: { "4111": "masked" } },
    { label: "unknown id path", record: { metadata: { id: `memop_${COLLISION_UUID}` } } },
    { label: "unknown digest", record: { metadata: { digest: "4111" + "0".repeat(60) } } },
    { label: "unknown timestamp", record: { metadata: { timestamp: 1_800_004_111_000 } } },
    { label: "email prefix", record: { content: "ada." } }
  ])("rejects a leak in $label even alongside a valid generated id", ({ label, record }) => {
    expect(() => expectNoMaskedValuePrefix(JSON.stringify(collisionStore(record)), label === "email prefix" ? "ada." : "4111")).toThrow();
  });

  it.each([
    { label: "dotted object key", document: { "operations.0.id": `memop_${COLLISION_UUID}` } },
    { label: "string index instead of array", document: { operations: { "0": { id: `memop_${COLLISION_UUID}` } } } }
  ])("does not confuse $label with a censused path", ({ document }) => {
    expect(() => expectNoMaskedValuePrefix(JSON.stringify(document), "4111")).toThrow();
  });

  const censusCases = generatedStoreFields.map((field) => ({ ...field, label: JSON.stringify(field.path) }));
  it.each(censusCases)("allows the exact generated grammar at $label", ({ path: trail, example }) => {
    expect(example).toContain("4111");
    expect(() => expectNoMaskedValuePrefix(JSON.stringify(storeWithLeaf(trail, example)), "4111")).not.toThrow();
  });
  it.each(censusCases)("rejects a malformed generated value at $label", ({ path: trail, example }) => {
    expect(() => expectNoMaskedValuePrefix(JSON.stringify(storeWithLeaf(trail, `${example} 4111 1111`)), "4111")).toThrow();
  });

  it.each([
    { label: "unmasked card", value: "memop_4111 1111" },
    { label: "invalid without a prefix", value: "memop_invalid" },
    { label: "wrong UUID version", value: "memop_00000000-0000-5111-8000-000000000001" },
    { label: "wrong UUID variant", value: "memop_00000000-0000-4111-7000-000000000001" },
    { label: "trailing newline", value: `memop_${COLLISION_UUID}\n` },
    { label: "leading text", value: `prefix-memop_${COLLISION_UUID}` },
    { label: "number", value: 4111 },
    { label: "null", value: null },
    { label: "object", value: { content: "4111 1111" } },
    { label: "array", value: [`memop_${COLLISION_UUID}`] }
  ])("rejects generated-id substitution: $label", ({ value }) => {
    expect(() => expectNoMaskedValuePrefix(JSON.stringify({ operations: [{ id: value }] }), "4111")).toThrow();
  });

  it("rejects an impossible ISO timestamp and permits only the audit axis's explicit absence", () => {
    expect(() => expectNoMaskedValuePrefix(JSON.stringify({ records: [{ createdAt: "4111-02-30T00:00:00.000Z" }] }), "4111")).toThrow();
    expect(() => expectNoMaskedValuePrefix(JSON.stringify({ operations: [{ after: { omegaAuditAxes: { sessionId: null } } }] }), "4111")).not.toThrow();
    expect(() => expectNoMaskedValuePrefix(JSON.stringify({ records: [{ sessionId: null }] }), "4111")).toThrow();
  });

  it("real chatCommand keeps masked values private when every store id carries -4111-", async () => {
    const workspace = mkdtempSync(path.join(scratch, "ws-"));
    const home = mkdtempSync(path.join(scratch, "home-"));
    const chunks: string[] = [];
    const original = globalThis.crypto.randomUUID;
    let sequence = 0;
    // memory/internal/id.ts reads Web Crypto at call time, including from the built memory package.
    // Unique suffixes keep all store/run identities distinct; only this test's generator is replaced.
    const ids = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() =>
      `00000000-0000-4111-8000-${(++sequence).toString(16).padStart(12, "0")}`);
    try {
      const code = await chatCommand(["--backend", "echo", MASKED_MESSAGE], {
        stdout: { write: (value: string) => (chunks.push(value), true) },
        isTty: false,
        color: false,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, "brain"), OMEGA_NO_UPDATE_CHECK: "1" },
        workspace,
        sessionStore: new InMemoryDurableRunStore()
      });
      const text = chunks.join("");
      expect(code, text).toBe(0);
      expect(noticeLines(text)).toEqual(["  memory: masked pii.email, pii.credit-card in 3 writes"]);
      const file = readMemoryStoreText(path.join(workspace, ".omega", "chat-memory.json"));
      expect(ids).toHaveBeenCalled();
      expect(file).toContain("4111"); // The original raw four-character assertion necessarily fails.
      const store = JSON.parse(file) as { operations: { id: string }[] };
      expect(store.operations.length).toBeGreaterThan(0);
      for (const operation of store.operations) expect(operation.id).toContain("-4111-");
      for (const value of [EMAIL, CARD]) {
        expectNoMaskedValuePrefix(file, value.slice(0, 4));
        expect(file).not.toContain(createHash("sha256").update(value).digest("hex").slice(0, 12));
      }
      expect(file).not.toContain("valueHash");
      expect(file).not.toContain("valueLength");
    } finally {
      ids.mockRestore();
    }
    expect(globalThis.crypto.randomUUID).toBe(original);
  }, 60_000);
});

describe("omega chat (line mode) and masked memory writes", () => {
  it("a turn whose message holds an e-mail address and a card number prints one line: the kinds and every masked write, no value", async () => {
    const result = await chatOnce(MASKED_MESSAGE);
    expect(result.code, result.text).toBe(0);
    expect(noticeLines(result.text)).toEqual([`  ${NOTICE}`]);
    for (const line of noticeLines(result.text)) {
      expect(line).not.toContain("ada.");
      expect(line).not.toContain("4111");
    }
    // The run's write of the message (session) and the chat's own project note of the turn (workspace).
    const masked = await maskedRecords(result.memory);
    expect(masked.map((record) => [record.scope, record.tags])).toEqual([["session", ["conversation"]], ["workspace", ["conversation", "project"]]]);
    expect(noticeCount(noticeLines(result.text)[0])).toBe(masked.length);
  }, 60_000);

  it("the offline echo backend repeats the message, so the reply's write is masked too: one line, a count of 3", async () => {
    const result = await chatOnce(MASKED_MESSAGE, [], ["--backend", "echo"]);
    expect(result.code, result.text).toBe(0);
    expect(noticeLines(result.text)).toEqual(["  memory: masked pii.email, pii.credit-card in 3 writes"]);
    expect(await maskedRecords(result.memory)).toHaveLength(3);
  }, 60_000);

  it("the chat's own File store (.omega/chat-memory.json) keeps each masked value's kind and location, and no hash, length or prefix of it", async () => {
    // Lead ruling 284: at b35cd76bb this file held 10 `valueHash` fields, each an unkeyed SHA-256 prefix of the address
    // or card number. No `memory` is passed, so the chat writes to its default store in the workspace.
    const workspace = mkdtempSync(path.join(scratch, "ws-"));
    const home = mkdtempSync(path.join(scratch, "home-"));
    const chunks: string[] = [];
    const code = await chatCommand(["--backend", "echo", MASKED_MESSAGE], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: false,
      color: false,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, "brain"), OMEGA_NO_UPDATE_CHECK: "1" },
      workspace,
      sessionStore: new InMemoryDurableRunStore()
    });
    const text = chunks.join("");
    expect(code, text).toBe(0);
    expect(noticeLines(text)).toEqual(["  memory: masked pii.email, pii.credit-card in 3 writes"]);
    const file = readMemoryStoreText(path.join(workspace, ".omega", "chat-memory.json"));
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    for (const value of [EMAIL, CARD]) {
      expectNoMaskedValuePrefix(file, value.slice(0, 4));
      expect(file).not.toContain(sha256(value).slice(0, 12));
    }
    expect(file).not.toContain("valueHash");
    expect(file).not.toContain("valueLength");
    // Every stored personal-data finding, in the records and the operation log, is its kind and location.
    const findings: Record<string, unknown>[] = [];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value !== null && typeof value === "object") {
        const object = value as Record<string, unknown>;
        if (object.class === "pii" && typeof object.detector === "string") findings.push(object);
        else Object.values(object).forEach(visit);
      }
    };
    visit(JSON.parse(file));
    expect(findings.length).toBeGreaterThanOrEqual(6);
    // Kind and location: detector, class, field, and where the label begins in the stored text (lead ruling 316 Q8).
    for (const finding of findings) expect(Object.keys(finding).sort()).toEqual(["class", "detector", "field", "start"]);
  }, 60_000);

  it("a fact the model stores with the chat's remember tool: one line, and the tool result says what the store kept", async () => {
    const result = await chatOnce("Please remember my billing contact.", [], undefined, new RememberProvider(FACT));
    expect(result.code, result.text).toBe(0);
    expect(noticeLines(result.text)).toEqual(["  memory: masked pii.email in 1 write"]);
    const masked = await maskedRecords(result.memory);
    expect(masked.map((record) => record.content)).toEqual(["The user's billing contact is [REDACTED:pii.email]"]);
    // The society brain's copy of the fact is what the store kept, not the address.
    expect(filesUnder(result.brainDir)).not.toContain(EMAIL);

    const json = await chatOnce("Please remember my billing contact.", ["--json"], undefined, new RememberProvider(FACT));
    const turn = turnRecord(json.text) as { memoriesMasked?: RunOutput["memoriesMasked"]; toolResults?: { name: string; summary?: string }[] } | undefined;
    const [stored] = await maskedRecords(json.memory);
    expect(turn?.memoriesMasked).toEqual([{ memoryId: stored?.id, fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") }]);
    // The tool's result says what was stored, so its summary in the turn record holds no address either.
    const summary = turn?.toolResults?.find((result) => result.name === "remember")?.summary;
    expect(summary).toBeDefined();
    expect(summary).not.toContain(EMAIL);
  }, 60_000);

  it("a correction that teaches a convention holding an e-mail address: the stored convention is counted", async () => {
    const result = await chatOnce(`/correct always send the invoices to ${EMAIL}`);
    expect(result.code, result.text).toBe(0);
    const masked = await maskedRecords(result.memory);
    expect(masked.some((record) => record.tags.includes("convention"))).toBe(true);
    expect(noticeLines(result.text)).toEqual([`  memory: masked pii.email in ${masked.length} ${masked.length === 1 ? "write" : "writes"}`]);
  }, 60_000);

  it("a turn that masked nothing prints no such line", async () => {
    const result = await chatOnce("Ship the order on Friday.");
    expect(result.code, result.text).toBe(0);
    expect(noticeLines(result.text)).toEqual([]);
  }, 60_000);

  it("--json: the turn record carries memoriesMasked (fields and kinds, no value) and prints no notice line", async () => {
    const result = await chatOnce(MASKED_MESSAGE, ["--json"]);
    expect(result.code, result.text).toBe(0);
    expect(noticeLines(result.text)).toEqual([]);
    const turn = turnRecord(result.text) as { memoriesMasked?: RunOutput["memoriesMasked"] } | undefined;
    const entry = { fields: ["content"], kinds: ["pii.email", "pii.credit-card"], optIn: expect.stringContaining("redactPii: false") };
    expect(turn?.memoriesMasked).toEqual([{ memoryId: expect.any(String), ...entry }, { memoryId: expect.any(String), ...entry }]);
    expect(turn?.memoriesMasked?.map((masked) => masked.memoryId).sort()).toEqual((await maskedRecords(result.memory)).map((record) => record.id).sort());
    // The random id of a record can hold any four digits, so it is checked by its form and left out of the search.
    for (const { memoryId, ...shown } of turn?.memoriesMasked ?? []) {
      expect(memoryId).toMatch(/^mem_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
      expect(JSON.stringify(shown)).not.toContain("ada.");
      expect(JSON.stringify(shown)).not.toContain("4111");
    }
  }, 60_000);

  it("--json: a turn that masked nothing has no memoriesMasked", async () => {
    const result = await chatOnce("Ship the order on Friday.", ["--json"]);
    const turn = turnRecord(result.text);
    expect(turn).toBeDefined();
    expect(turn).not.toHaveProperty("memoriesMasked");
  }, 60_000);
});

describe("the notice line", () => {
  // Imported here, not at the top, so the chat cases above run (and fail by assertion) on a tree without it.
  const notice = () => import("./memory-masked-notice.js");

  it("counts the masked writes and names each kind once, in the order found; nothing for no masked write", async () => {
    const { formatMemoryMaskedNotice } = await notice();
    const entry = (kinds: string[]) => ({ memoryId: "m", fields: ["content"], kinds, optIn: "x" });
    expect(formatMemoryMaskedNotice([entry(["pii.email"])])).toBe("memory: masked pii.email in 1 write");
    expect(formatMemoryMaskedNotice([entry(["pii.phone-e164"]), entry(["pii.email", "pii.phone-e164"])])).toBe("memory: masked pii.phone-e164, pii.email in 2 writes");
    expect(formatMemoryMaskedNotice(undefined)).toBeUndefined();
    expect(formatMemoryMaskedNotice([])).toBeUndefined();
  });

  it("a host's own writes join the run's report, and two merged runs keep both reports", async () => {
    const { concatMemoriesMasked, withHostMemoryWrites, withMaskedMemoryWrites } = await notice();
    const masked = await new InMemoryMemoryStore().put({ scope: "session", sessionId: "s", content: `Reach me at ${EMAIL}.`, tags: [], importance: 0.3 });
    const plain = await new InMemoryMemoryStore().put({ scope: "session", sessionId: "s", content: "Friday.", tags: [], importance: 0.3 });
    const run = { memoriesWritten: [], toolResults: [], memoriesMasked: [{ memoryId: "r1", fields: ["content"], kinds: ["pii.phone-e164"], optIn: "x" }] } as unknown as RunOutput;
    const out = withMaskedMemoryWrites(run, [masked, plain]);
    expect(out.memoriesMasked?.map((entry) => [entry.memoryId, entry.kinds])).toEqual([["r1", ["pii.phone-e164"]], [masked.id, ["pii.email"]]]);
    expect(withMaskedMemoryWrites(run, [plain])).toBe(run);
    // The TUI's accepted conversation memory: written records, and the masked ones reported (the verify's mutant M2).
    const accepted = withHostMemoryWrites(run, [masked, plain]);
    expect(accepted.memoriesWritten).toEqual([masked, plain]);
    expect(accepted.memoriesMasked?.map((entry) => entry.memoryId)).toEqual(["r1", masked.id]);
    expect(concatMemoriesMasked(run, out).memoriesMasked).toHaveLength(3);
    expect(concatMemoriesMasked({ memoriesWritten: [] } as unknown as RunOutput, { memoriesWritten: [] } as unknown as RunOutput)).toEqual({});
  });

  it("the remember tool's result reports a masked write, and the report joins the run's once, however often it is folded", async () => {
    const { withMaskedMemoryWrites } = await notice();
    const memory = new InMemoryMemoryStore();
    const remember = createChatMemoryTools({ memory, workspaceId: "ws", agentId: "omega-chat" }).find((tool) => tool.name === "remember")!;
    const result = (await remember.execute({ fact: FACT }, {} as never)) as Record<string, unknown>;
    const [stored] = await memory.list();
    expect(result).toEqual(expect.objectContaining({ ok: true, id: stored?.id, remembered: stored?.content }));
    expect(result.masked).toEqual({ fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") });
    expect(JSON.stringify(result)).not.toContain(EMAIL);

    const run = { memoriesWritten: [], toolResults: [{ id: "c1", name: "remember", ok: true, content: result }] } as unknown as RunOutput;
    const once = withMaskedMemoryWrites(run, []);
    expect(once.memoriesMasked).toEqual([{ memoryId: stored?.id, fields: ["content"], kinds: ["pii.email"], optIn: expect.any(String) }]);
    expect(withMaskedMemoryWrites(once, stored === undefined ? [] : [stored]).memoriesMasked).toHaveLength(1);
    // A tool of another name, or a remember result without `masked`, adds nothing.
    const other = { memoriesWritten: [], toolResults: [{ id: "c2", name: "note", ok: true, content: result }, { id: "c3", name: "remember", ok: true, content: { ok: true, id: "m" } }] } as unknown as RunOutput;
    expect(withMaskedMemoryWrites(other, [])).toBe(other);
  });
});

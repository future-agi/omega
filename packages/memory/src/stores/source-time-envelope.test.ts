import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBitemporalEnvelope, readBitemporalEnvelope, withBitemporalEnvelope } from "../temporal/envelope.js";
import type { JsonObject, JsonValue, MemoryRecord } from "../types.js";
import { FileMemoryStore, InMemoryMemoryStore, memoryRecordToJson, type MemoryStoreEmbeddingOptions } from "./memory.js";

// No import of the new helper: RED exercises the real stores before that module exists.
const clock = vi.hoisted(() => ({ ids: 0, ticks: 0, epoch: Date.parse("2026-11-01T12:00:00.000Z") }));
vi.mock("../internal/id.js", () => ({
  createId: (prefix: string) => `${prefix}_source_time_${++clock.ids}`,
  nowIso: () => new Date(clock.epoch + clock.ticks++).toISOString()
}));

type Options = MemoryStoreEmbeddingOptions & { readonly sourceTimeEnvelope?: boolean };
type Input = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const NOW = "2026-11-01T12:00:00.000Z";
const SOURCE_TIME = "2020-02-03T04:05:06.000Z";
const baseOptions: Options = { embedder: null, selector: null, lexical: null, graph: false };
const directories: string[] = [];
const resetClock = () => { clock.ids = 0; clock.ticks = 0; };
beforeEach(resetClock);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function memoryFile(): Promise<string> {
  const root = path.resolve(import.meta.dirname, "../../../../.omega/l4b/source-time-tests");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "store-"));
  directories.push(directory);
  return path.join(directory, "memory.json");
}

function note(timestamp: JsonValue = SOURCE_TIME): Input {
  return {
    scope: "org", orgId: "acme", content: "Approval requires a ticket.", tags: ["policy"], importance: 0.5,
    metadata: { source: { timestamp, documentId: "policy-1" }, untouched: "keep" }
  };
}

// The raw file is inspected here, so opt out of at-rest encryption without copying (accessors and
// prototypes on the options must stay untouched).
function clearText(options: Options): Options {
  Object.defineProperty(options, "encryption", { value: false, enumerable: false, configurable: true });
  return options;
}

async function fixture(kind: "memory" | "file", options: Options = baseOptions) {
  const file = kind === "file" ? await memoryFile() : undefined;
  const store = file === undefined ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, clearText(options));
  return { store, file };
}

function offOptions(mode: string) {
  const getter = vi.fn(() => { throw new Error("sourceTimeEnvelope accessor must not run"); });
  let options: Options = { ...baseOptions };
  if (mode === "false") options = { ...baseOptions, sourceTimeEnvelope: false };
  if (mode === "inherited") Object.setPrototypeOf(options, { sourceTimeEnvelope: true });
  if (mode === "accessor") Object.defineProperty(options, "sourceTimeEnvelope", { enumerable: true, get: getter });
  if (mode === "inherited-accessor") Object.setPrototypeOf(options, Object.defineProperty({}, "sourceTimeEnvelope", { get: getter }));
  if (mode === "truthy") Object.defineProperty(options, "sourceTimeEnvelope", { value: "true", enumerable: true });
  return { options, getter };
}

for (const kind of ["memory", "file"] as const) {
  describe(`${kind}: sourceTimeEnvelope`, () => {
    async function capture(options: Options) {
      resetClock();
      const { store, file } = await fixture(kind, options);
      const saved = await store.put(note());
      const list = await store.list();
      const operations = await store.listOperations();
      const history = await store.history(saved.id);
      const search = await store.search({ text: "Approval ticket", scopes: ["org"], orgId: "acme", now: NOW });
      return { saved, list, operations, history, search,
        bytes: file === undefined ? JSON.stringify({ list, operations }) : await readFile(file, "utf8") };
    }

    it.each(["omitted", "false", "inherited", "accessor", "inherited-accessor", "truthy"])(
      "OFF_STORED_BYTES_UNCHANGED: %s preserves outputs, history and search diagnostics", async (mode) => {
        const baseline = await capture(baseOptions);
        const { options, getter } = offOptions(mode);
        const actual = await capture(options);
        expect(actual).toEqual(baseline);
        expect(actual.bytes).toBe(baseline.bytes);
        expect(actual.saved.metadata).toEqual(note().metadata);
        expect(Object.hasOwn(actual.saved.metadata!, "omegaTemporal")).toBe(false);
        expect(getter).not.toHaveBeenCalled();
      }
    );

    it.each([SOURCE_TIME, "2020-02-03T04:05:06+05:30", "2020-02-03T04:05:06.123-07:00", "2020-02-03T04:05:06+0530"])(
      "ON_ATTACHES_FROM_SOURCE_TIMESTAMP: %s", async (timestamp) => {
        const { store, file } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
        const input = note(timestamp);
        const before = JSON.stringify(input);
        Object.freeze(input.metadata!.source);
        Object.freeze(input.metadata);
        Object.freeze(input);
        const saved = await store.put(input);
        expect(readBitemporalEnvelope(saved.metadata)).toEqual(createBitemporalEnvelope({
          validFrom: timestamp, recordedAt: saved.createdAt, coverage: "asserted"
        }));
        expect(saved.createdAt).toBe(NOW);
        expect(saved.updatedAt).toBe(saved.createdAt);
        expect(saved.content).toBe(input.content);
        expect(saved.metadata!.source).toEqual(input.metadata!.source);
        expect(saved.metadata!.untouched).toBe("keep");
        expect(JSON.stringify(input)).toBe(before);
        expect(await store.get(saved.id)).toEqual(saved);
        const history = await store.history(saved.id);
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ kind: "record.put", after: memoryRecordToJson(saved) });
        if (file !== undefined) expect(await new FileMemoryStore(file, { encryption: false }).get(saved.id)).toEqual(saved);
      }
    );

    it.each([
      "2023-02-29T04:05:06Z",
      "2021-02-30T00:00:00Z",
      "2020-04-31T04:05:06+05:30",
      "2100-02-29T00:00:00Z",
      "2020-01-01T24:00:00Z"
    ])("ON_IMPOSSIBLE_CALENDAR_TIMESTAMP_NO_ENVELOPE: %s", async (timestamp) => {
      const input = note(timestamp);
      resetClock();
      const { store: baselineStore, file: baselineFile } = await fixture(kind);
      const baseline = await baselineStore.put(input);
      resetClock();
      const { store, file } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
      const saved = await store.put(input);
      expect(saved).toEqual(baseline);
      expect(saved.metadata).toEqual(input.metadata);
      expect(Object.hasOwn(saved.metadata!, "omegaTemporal")).toBe(false);
      expect(await store.get(saved.id)).toEqual(baseline);
      expect(await store.history(saved.id)).toEqual(await baselineStore.history(baseline.id));
      if (file !== undefined && baselineFile !== undefined) {
        expect(await readFile(file, "utf8")).toBe(await readFile(baselineFile, "utf8"));
        expect(await new FileMemoryStore(file, { encryption: false }).get(saved.id)).toEqual(baseline);
      }
    });

    it.each(["2024-02-29T04:05:06Z", "2000-02-29T00:00:00+05:30"])(
      "ON_GREGORIAN_LEAP_DAY_ACCEPTED_VERBATIM: %s", async (timestamp) => {
        const { store, file } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
        const saved = await store.put(note(timestamp));
        expect(readBitemporalEnvelope(saved.metadata)).toEqual(createBitemporalEnvelope({
          validFrom: timestamp, recordedAt: saved.createdAt, coverage: "asserted"
        }));
        expect(await store.get(saved.id)).toEqual(saved);
        if (file !== undefined) expect(await new FileMemoryStore(file, { encryption: false }).get(saved.id)).toEqual(saved);
      }
    );

    it("ON_RECORDED_AT_EQUALS_CREATED_AT: never uses a second clock read", async () => {
      const { store } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
      const saved = await store.put(note());
      expect(readBitemporalEnvelope(saved.metadata)?.recordedAt).toBe(saved.createdAt);
      const history = await store.history(saved.id);
      expect(history[0]!.createdAt).not.toBe(saved.createdAt);
      expect(clock.ticks).toBe(2); // one record timestamp, one operation timestamp
    });

    it("ON_NEVER_REPLACES_EXISTING_ENVELOPE: preserves valid intervals and caller input", async () => {
      const { store } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
      const envelope = createBitemporalEnvelope({ validFrom: "2018-01-01T00:00:00Z", validTo: "2019-01-01T00:00:00Z",
        recordedAt: "2018-02-01T00:00:00Z", coverage: "observed" });
      const input = { ...note(), metadata: withBitemporalEnvelope(note().metadata, envelope) };
      const before = JSON.stringify(input);
      const saved = await store.put(input);
      expect(saved.metadata).toEqual(input.metadata);
      expect(readBitemporalEnvelope(saved.metadata)).toEqual(envelope);
      expect(JSON.stringify(input)).toBe(before);
    });

    it.each<JsonValue>([null, false, "broken", {}, { protocol: "future-temporal/v9" }])(
      "ON_NEVER_REPLACES_EXISTING_ENVELOPE: presence blocks repair even for %j", async (existing) => {
        const { store, file } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
        const input = { ...note(), metadata: { ...note().metadata, omegaTemporal: existing } };
        const saved = await store.put(input);
        expect(saved.metadata).toEqual(input.metadata);
        expect(saved.metadata!.omegaTemporal).toEqual(existing);
        if (file !== undefined) expect(await new FileMemoryStore(file, { encryption: false }).get(saved.id)).toEqual(saved);
      }
    );

    it.each<JsonValue>(["not a timestamp", "2020-02-03", "2020-02-03T04:05:06", "2020-02-03T04:05:06.123", "2020-13-03T04:05:06Z", "2020-02-03T04:05:06+99:99", "Mon, 03 Feb 2020 04:05:06 GMT", "", null, 123])(
      "ON_UNPARSEABLE_OR_NAIVE_TIMESTAMP_NO_ENVELOPE: %j", async (timestamp) => {
        const { store } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
        const input = note(timestamp);
        const saved = await store.put(input);
        expect(saved.metadata).toEqual(input.metadata);
        expect(readBitemporalEnvelope(saved.metadata)).toBeUndefined();
      }
    );

    it.each<JsonObject | undefined>([undefined, {}, { source: {} }, { source: null }, { source: [] }, { source: "no timestamp" }])(
      "ON_UNPARSEABLE_OR_NAIVE_TIMESTAMP_NO_ENVELOPE: absent source in %j", async (metadata) => {
        const { store } = await fixture(kind, { ...baseOptions, sourceTimeEnvelope: true });
        const { metadata: _metadata, ...input } = note();
        const saved = await store.put({ ...input, ...(metadata === undefined ? {} : { metadata }) });
        expect(saved.metadata).toEqual(metadata);
      }
    );

    it("ON_ATTACHES_FROM_SOURCE_TIMESTAMP: non-enumerable own data true also opts in", async () => {
      const options: Options = { ...baseOptions };
      Object.defineProperty(options, "sourceTimeEnvelope", { value: true });
      const { store } = await fixture(kind, options);
      expect(readBitemporalEnvelope((await store.put(note())).metadata)?.validFrom).toBe(SOURCE_TIME);
    });
  });
}

it("FILE_STORE_CONCURRENT_PUTS_STILL_ATOMIC: separate instances retain records, envelopes and one operation each", async () => {
  const file = await memoryFile();
  const stores = Array.from({ length: 3 }, () => new FileMemoryStore(file, { ...baseOptions, sourceTimeEnvelope: true, encryption: false } as Options));
  await Promise.all(stores.map((store) => store.list()));
  const saved = await Promise.all(Array.from({ length: 12 }, (_, index) => stores[index % stores.length]!.put({
    ...note(), content: `Approval policy ${index} requires a ticket.`
  })));
  const reloaded = new FileMemoryStore(file, { encryption: false });
  const records = await reloaded.list();
  const operations = await reloaded.listOperations();
  expect(records).toHaveLength(saved.length);
  expect(new Set(records.map((record) => record.id))).toEqual(new Set(saved.map((record) => record.id)));
  expect(operations).toHaveLength(saved.length);
  for (const record of saved) {
    expect(await reloaded.get(record.id)).toEqual(record);
    expect(readBitemporalEnvelope(record.metadata)).toEqual(createBitemporalEnvelope({
      validFrom: SOURCE_TIME, recordedAt: record.createdAt, coverage: "asserted"
    }));
    expect(operations.filter((operation) => operation.memoryId === record.id)).toEqual([
      expect.objectContaining({ kind: "record.put", after: memoryRecordToJson(record) })
    ]);
  }
  const document = JSON.parse(await readFile(file, "utf8"));
  expect(document.records).toHaveLength(saved.length);
  expect(document.operations).toHaveLength(saved.length);
});

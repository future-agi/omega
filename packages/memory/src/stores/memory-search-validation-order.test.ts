import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryQuery } from "../types.js";
import { FileMemoryStore } from "./memory.js";
import { assertMemoryQuery, MemoryQueryValidationError } from "./memory-store-guards.js";
import { MemoryIdentityRequiredError, MemoryScopeError } from "./memory-tenant-refusals.js";

// Observe real I/O, including a warm store's stat-only refresh; do not replace the loader.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), stat: vi.fn(actual.stat) };
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

type Tenancy = "single-org" | "multi-tenant";
type LoadState = "cold" | "loaded";

async function fileStore(tenancy: Tenancy, state: LoadState, corrupt = true): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-c02497-search-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  await writeFile(file, "{}", "utf8");
  const store = new FileMemoryStore(file, { tenancy, embedder: null, selector: null, encryption: false });
  if (state === "loaded") await store.list(undefined, { allTenants: true });
  // A different size forces the warm-store refresh path to read if validation is late.
  if (corrupt) await writeFile(file, "not a memory JSON document", "utf8");
  vi.mocked(readFile).mockClear();
  vi.mocked(stat).mockClear();
  return store;
}

function noFileIO(): void {
  expect(readFile).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
}

function identity(tenancy: Tenancy): { orgId?: string } {
  return tenancy === "multi-tenant" ? { orgId: "acme" } : {};
}

const malformedText = [
  { label: "missing text", fields: {}, message: "A memory query needs `text` as a string (got nothing)." },
  { label: "undefined text", fields: { text: undefined }, message: "A memory query needs `text` as a string (got nothing)." },
  { label: "null text", fields: { text: null }, message: "A memory query needs `text` as a string (got null)." },
  { label: "numeric text", fields: { text: 0 }, message: "A memory query needs `text` as a string (got a number)." },
  { label: "array text", fields: { text: [] }, message: "A memory query needs `text` as a string (got an array)." }
];

const acceptedDates = [
  "2030-01-01T00:00:00.000Z",
  "2030-01-01T01:00:00+01:00",
  "2030-01-01",
  "Tue, 01 Jan 2030 00:00:00 GMT",
  "January 1, 2030 00:00:00 GMT",
  "01/01/2030"
];

describe.each(["cold", "loaded"] as const)("C02497: %s file store", (state) => {
  describe.each(["single-org", "multi-tenant"] as const)("%s search", (tenancy) => {
    it.each(malformedText)("rejects $label before any file I/O", async ({ fields, message }) => {
      const store = await fileStore(tenancy, state);
      const query = { scopes: ["global"], ...identity(tenancy), ...fields } as unknown as MemoryQuery;
      const result = store.search(query);
      await expect(result).rejects.toBeInstanceOf(MemoryQueryValidationError);
      await expect(result).rejects.toMatchObject({ name: "MemoryQueryValidationError", code: "MEMORY_QUERY_INVALID", message });
      noFileIO();
    });

    it("keeps the existing empty-query-object refusal before I/O", async () => {
      const store = await fileStore(tenancy, state);
      await expect(store.search({} as MemoryQuery)).rejects.toThrowError(
        new MemoryQueryValidationError("A memory query needs `text` as a string (got nothing).")
      );
      noFileIO();
    });

    it("rejects an unparseable now before I/O with wording that matches Date.parse", async () => {
      const store = await fileStore(tenancy, state);
      const result = store.search({ text: "recall", scopes: ["global"], ...identity(tenancy), now: "not-a-date" });
      await expect(result).rejects.toBeInstanceOf(MemoryQueryValidationError);
      await expect(result).rejects.toMatchObject({
        code: "MEMORY_QUERY_INVALID",
        message: "A memory query's `now` must be an ISO-8601 instant or another date string Date.parse accepts (got \"not-a-date\")."
      });
      noFileIO();
    });

    it("keeps a non-primitive tenant id ahead of missing text", async () => {
      const store = await fileStore(tenancy, state);
      const query = { scopes: ["global"], orgId: {} } as unknown as MemoryQuery;
      await expect(store.search(query)).rejects.toBeInstanceOf(tenancy === "multi-tenant" ? MemoryScopeError : TypeError);
      noFileIO();
    });

    it("keeps a non-primitive scope ahead of missing text", async () => {
      const store = await fileStore(tenancy, state);
      const query = { scopes: [{}], ...identity(tenancy) } as unknown as MemoryQuery;
      await expect(store.search(query)).rejects.toBeInstanceOf(tenancy === "multi-tenant" ? MemoryScopeError : TypeError);
      noFileIO();
    });

    it("still reaches the corrupt-file control for a valid query", async () => {
      const store = await fileStore(tenancy, state);
      await expect(store.search({ text: "recall", scopes: ["global"], ...identity(tenancy) })).rejects.toBeInstanceOf(SyntaxError);
      expect(readFile).toHaveBeenCalled();
      expect(stat).toHaveBeenCalled();
    });

    it("preserves empty-string text as a valid query, not a missing string", async () => {
      const store = await fileStore(tenancy, state, false);
      await expect(store.search({ text: "", scopes: ["global"], ...identity(tenancy) })).resolves.toEqual([]);
    });

    it.each(acceptedDates)("keeps the date input %s accepted by file search", async (now) => {
      const store = await fileStore(tenancy, state, false);
      await expect(store.search({ text: "recall", scopes: ["global"], ...identity(tenancy), now })).resolves.toEqual([]);
    });
  });

  it("keeps missing multi-tenant identity ahead of missing text", async () => {
    const store = await fileStore("multi-tenant", state);
    const result = store.search({ scopes: ["global"] } as MemoryQuery);
    await expect(result).rejects.toBeInstanceOf(MemoryIdentityRequiredError);
    await expect(result).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED", operation: "search" });
    noFileIO();
  });

  it("keeps an owner without an organization ahead of missing text", async () => {
    const store = await fileStore("multi-tenant", state);
    const result = store.search({ scopes: ["user"], ownerId: "ada" } as MemoryQuery);
    await expect(result).rejects.toBeInstanceOf(MemoryScopeError);
    await expect(result).rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "search" });
    noFileIO();
  });
});

describe("C02497: the date guard describes its existing acceptance rule", () => {
  it.each(acceptedDates)("retains the finite Date.parse input %s", (now) => {
    expect(Number.isFinite(Date.parse(now))).toBe(true);
    expect(() => assertMemoryQuery({ text: "recall", scopes: ["global"], now })).not.toThrow();
  });

  it("still accepts omitted now and an explicitly undefined now", () => {
    expect(() => assertMemoryQuery({ text: "recall", scopes: ["global"] })).not.toThrow();
    expect(() => assertMemoryQuery({ text: "recall", scopes: ["global"], now: undefined } as unknown as MemoryQuery)).not.toThrow();
  });

  it("does not add a string-only restriction to runtime now values", () => {
    // JSON/JavaScript callers can supply values outside the TypeScript type. The old
    // Date.parse predicate coerces these too, so the message must not promise ISO-only or string-only.
    for (const now of [0, [2030], { toString: () => "2030-01-01T00:00:00.000Z" }]) {
      expect(Number.isFinite(Date.parse(now as unknown as string))).toBe(true);
      expect(() => assertMemoryQuery({ text: "recall", scopes: ["global"], now } as unknown as MemoryQuery)).not.toThrow();
    }
  });

  it.each([
    { now: "not-a-date", message: "A memory query's `now` must be an ISO-8601 instant or another date string Date.parse accepts (got \"not-a-date\")." },
    { now: "", message: "A memory query's `now` must be an ISO-8601 instant or another date string Date.parse accepts (got \"\")." },
    { now: "2030-13-01T00:00:00.000Z", message: "A memory query's `now` must be an ISO-8601 instant or another date string Date.parse accepts (got \"2030-13-01T00:00:00.000Z\")." }
  ])("retains rejection of $now with accurate wording", ({ now, message }) => {
    expect(Number.isFinite(Date.parse(now))).toBe(false);
    const check = () => assertMemoryQuery({ text: "recall", scopes: ["global"], now });
    expect(check).toThrowError(MemoryQueryValidationError);
    expect(check).toThrowError(message);
  });
});

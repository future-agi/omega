// `omega memory put` prints and stores nothing of a masked value (lead rulings 193 (2) and 284).
//
// At c321bea44 a masked put printed the stored record with `--json`, and each guard finding's `redactedPreview` held
// the value's first 4 characters (`ada.…(24 chars)`, `4111…(16 digits)`); the store file kept them twice (the record
// and its operation). At b35cd76bb each finding kept `valueLength` and `valueHash`, an unkeyed SHA-256 prefix of the
// value (ruling 284: never store a hash of personal or secret data). Now each keeps its kind and location only.

import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const UPGRADING = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/public-docs/help/upgrading.md");

const EMAIL = "ada.lovelace@example.com";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function io(): MemoryCommandIo & { out: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => void buf.push(v) }, stdin: process.stdin, out: () => buf.join("") };
}

// What a run generates (record and operation ids, timestamps, the temp store's path) is random, and the card's first
// digits, 4111, can turn up in it by chance (a full `pnpm test` run once failed this way). Those values are taken out
// first; the strict checks then read everything the command chose to print or keep.
const GENERATED_KEY = /^(?:id|ts|at|time|timestamp|store|path)$|(?:Id|At|Time|Path)$/;
function withoutGenerated(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutGenerated);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !GENERATED_KEY.test(key)).map(([key, inner]) => [key, withoutGenerated(inner)]));
  }
  return value;
}
function generatedValues(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((inner) => generatedValues(inner, into));
  else if (value !== null && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (GENERATED_KEY.test(key) && (typeof inner === "string" || typeof inner === "number")) into.push(String(inner));
      else generatedValues(inner, into);
    }
  }
  return into;
}
/** A JSON text without its generated fields; plain text with the given generated values replaced. */
function checked(text: string, generated: readonly string[] = []): string {
  try {
    return JSON.stringify(withoutGenerated(JSON.parse(text)));
  } catch {
    return generated.filter((value) => value.length > 0).reduce((rest, value) => rest.split(value).join("<generated>"), text);
  }
}

// An erase also leaves digests (whole values of 64 hex characters) and one sealed text in the store file. They are random
// too, so 4111 can stand in them by chance. Only the look for it skips them: every other look reads them as well.
function withoutDigests(text: string): string {
  return text.replace(/"[0-9a-f]{64}"(?!:)/g, '"<digest>"').replace(/"sealed":"[A-Za-z0-9+/=]{40,}"/g, '"sealed":"<sealed>"');
}

function expectNoPrefix(text: string): void {
  expect(text).not.toContain("ada.");
  expect(withoutDigests(text)).not.toContain("4111");
  expect(text).not.toMatch(/…\(\d+ (?:chars|digits)\)/);
}

/** No prefix, and no SHA-256 of a value (whole, or its first 12 hex characters) and no hash field. */
function expectNoValueTrace(text: string): void {
  expectNoPrefix(text);
  for (const value of [EMAIL, CARD]) {
    expect(text).not.toContain(sha256(value));
    expect(text).not.toContain(sha256(value).slice(0, 12));
  }
  expect(text).not.toContain("valueHash");
  expect(text).not.toContain("valueLength");
}

describe("the looks for a trace of a value", () => {
  const look = (fields: Record<string, unknown>) => () => expectNoValueTrace(checked(JSON.stringify({ metadata: fields })));

  it("let 4111 pass inside a random digest or sealed text only", () => {
    expect(look({ mac: "ab4111".padEnd(64, "0"), pairs: [{ sealed: "xY4111+/".padEnd(80, "A") }] })).not.toThrow();
    expect(look({ redactedPreview: "4111…(16 digits)" })).toThrow();
    expect(look({ note: "4111" })).toThrow();
    expect(look({ note: `card ${"ab4111".padEnd(64, "0")}` }), "a digest inside other text").toThrow();
    expect(look({ sealed: "4111" }), "a sealed field too short to be one").toThrow();
  });

  it("still find a hash of the value, whole or cut, and its field name", () => {
    for (const value of [EMAIL, CARD]) {
      expect(look({ mac: sha256(value) }), "the whole hash as a digest").toThrow();
      expect(look({ mac: sha256(value).slice(0, 12).padEnd(64, "0") }), "its first 12 characters in a digest").toThrow();
      expect(look({ note: `sha256:${sha256(value).slice(0, 12)}` })).toThrow();
    }
    expect(look({ valueHash: "0".repeat(64) })).toThrow();
    expect(look({ redactedPreview: "ada.…(24 chars)" })).toThrow();
  });
});

describe("omega memory put and the stored findings", () => {
  let dir: string;
  let store: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-cli-stored-findings-"));
    store = path.join(dir, "memory.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("--json prints each personal-data finding's kind and location, and no hash, length or prefix of the value; the store file neither", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", `Bill ${EMAIL}, card ${CARD}.`, "--json"], out);
    const receipt = JSON.parse(out.out()) as { record: { metadata?: { memoryGuard?: { findings?: Record<string, unknown>[] } } } };
    const findings = (receipt.record.metadata?.memoryGuard?.findings ?? []).filter((finding) => finding.class === "pii");
    // `start` is where each label begins in the stored text (lead ruling 316 Q8): "Bill [REDACTED:pii.email], card ...".
    expect(findings).toEqual([
      { detector: "pii.email", class: "pii", field: "text", start: 5 },
      { detector: "pii.credit-card", class: "pii", field: "text", start: 5 + "[REDACTED:pii.email], card ".length }
    ]);
    expectNoValueTrace(checked(out.out()));
    expectNoValueTrace(checked(readMemoryStoreText(store)));
  });

  it("the text output names the kinds masked and no prefix of a value", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", `Bill ${EMAIL}, card ${CARD}.`], out);
    expect(out.out()).toContain("masked personal data in content (pii.email, pii.credit-card)");
    expectNoPrefix(checked(out.out(), [dir, ...generatedValues(JSON.parse(readMemoryStoreText(store)))]));
  });
});

// A record stored before this release keeps its preview: `put` never rewrites a record. The upgrading page says how to
// drop one. At 2ac5a1da1 it named a plain `omega memory delete <memoryId>`, which leaves the record, preview included,
// in the File store's operation log (the `put`'s `after` and the delete's `before`) (the R1-memory-c verify's HIGH-2).
// This case runs the command the page names against that store, and checks the store file afterwards.
describe("a record stored before this release, and the way the upgrading page gives to drop its preview", () => {
  let dir: string;
  let store: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-cli-old-preview-"));
    store = path.join(dir, "memory.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Two older stored forms: an earlier release's value prefix, and b35cd76bb's length and unkeyed hash.
  const forms = {
    preview: { detector: "pii.email", class: "pii", redactedPreview: "ada.…(24 chars)", span: { start: 5, end: 29 }, field: "text" },
    hash: { detector: "pii.email", class: "pii", valueLength: 24, valueHash: `sha256:${sha256(EMAIL).slice(0, 12)}`, span: { start: 5, end: 29 }, field: "text" }
  };
  const legacy = (finding: Record<string, unknown>) => ({
    memoryGuard: { protocol: "omega-memory-guard/v0", verdict: "flagged", blocked: false, redacted: true, findings: [finding], contradictions: [] }
  });

  /** A record as an earlier form stored it, written as given (`--no-write-gate`); its id. */
  async function putLegacyRecord(finding: Record<string, unknown> = forms.preview): Promise<string> {
    const out = io();
    await memoryCommand(["put", "--store", store, "--no-write-gate", "--workspace-id", "ws_1", "--importance", "0.5", "--content", "Bill [REDACTED:pii.email].", "--metadata", JSON.stringify(legacy(finding)), "--json"], out);
    const id = (JSON.parse(out.out()) as { record: { id: string } }).record.id;
    expect(readMemoryStoreText(store)).toMatch(/ada\.|valueHash/);
    return id;
  }

  /** The command line the page names for dropping an old record's preview, from its stored-findings row. */
  function pageCommand(): string[] {
    const row = readFileSync(UPGRADING, "utf8").split("\n").find((line) => line.includes("Records stored before this release keep their old fields"));
    expect(row, "the upgrading row on stored findings").toBeDefined();
    const command = /`(omega memory delete <memoryId>[^`]*)`/.exec(row ?? "")?.[1];
    expect(command, "the delete command the row names").toBeDefined();
    return (command ?? "").split(" ").slice(2);
  }

  it("the command the page names leaves no prefix or hash of the value in the store file, for either older form", async () => {
    for (const finding of [forms.preview, forms.hash]) {
      const id = await putLegacyRecord(finding);
      const args = pageCommand().map((arg) => (arg === "<memoryId>" ? id : arg));
      await memoryCommand([...args, "--store", store], io());
      expectNoValueTrace(checked(readMemoryStoreText(store)));
    }
  });

  it("a put of a copy of the older record's metadata stores its finding as kind and location only", async () => {
    const out = io();
    await memoryCommand(["put", "--store", store, "--workspace-id", "ws_1", "--importance", "0.5", "--content", "Bill [REDACTED:pii.email].", "--metadata", JSON.stringify(legacy(forms.hash)), "--json"], out);
    const receipt = JSON.parse(out.out()) as { record: { metadata?: { memoryGuard?: { findings?: Record<string, unknown>[] } } } };
    expect(receipt.record.metadata?.memoryGuard?.findings).toEqual([{ detector: "pii.email", class: "pii", field: "text" }]);
    expectNoValueTrace(checked(readMemoryStoreText(store)));
  });

  it("a plain delete keeps it in the operation log, as the page says", async () => {
    const id = await putLegacyRecord();
    await memoryCommand(["delete", id, "--store", store], io());
    expect(readMemoryStoreText(store)).toContain("ada.");
    expect(readFileSync(UPGRADING, "utf8")).toContain("A plain `omega memory delete <memoryId>` keeps the record, preview included, in the store's operation log");
  });
});

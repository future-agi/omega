import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bindPayload } from "../backends/memory-pgvector-client.js";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, createMemoryPostgresEventStore } from "../event-log/index.js";
import { textEnd, textStart, wellFormedJson, wellFormedValue } from "./whole-text.js";

const text = "cut \ud83d here, the letters \\ud83d, whole \u{1F642}";
const repaired = "cut \ufffd here, the letters \\ud83d, whole \u{1F642}";

describe("text with half an emoji in memory", () => {
  it("is cut between whole characters, and any other half is U+FFFD in JSON", () => {
    expect(textStart("a\u{1F642}b", 2)).toBe("a");
    expect(textStart("a\u{1F642}b", 3)).toBe("a\u{1F642}");
    expect(textEnd("a\u{1F642}b", 2)).toBe("b");
    expect(textEnd("a\u{1F642}b", 9)).toBe("a\u{1F642}b");
    expect(JSON.parse(wellFormedJson({ text }))).toEqual({ text: repaired });
    const whole = { text: repaired };
    expect(wellFormedValue(whole)).toBe(whole);
  });

  it("is stored in the event log, in a file and in PostgreSQL, with a hash chain that still verifies", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-half-"));
    const rows: string[] = [];
    // Refuses a lone half in JSON, as PostgreSQL does for `jsonb`.
    const client = {
      query: (sql: string, params: readonly unknown[] = []) => {
        const json = params.find((param) => typeof param === "string" && param.startsWith("{"));
        if (typeof json === "string" && /(?<!\\)(?:\\\\)*\\ud[89a-f]/.test(json))
          throw new Error("invalid input syntax for type json");
        if (typeof json === "string" && /INSERT/.test(sql) && json.includes("eventHash"))
          rows.push(json);
        return /^\s*SELECT payload_json/.test(sql)
          ? rows.map((row) => ({ payload_json: row }))
          : [];
      },
    };
    try {
      for (const open of [
        () => createMemoryEventLog({ filePath: path.join(dir, "events.jsonl") }),
        () => createMemoryEventLog({ eventStore: createMemoryPostgresEventStore({ client }) }),
      ]) {
        const log = open();
        for (const content of [text, "next"]) {
          log.append({
            kind: "observe",
            scope: createMemoryScopeRef({ id: "m", scope: "user", userId: "u" }),
            producer: { id: "desk", source: "user" },
            content: { text: content },
          });
        }
        const appended = log.list();
        log.close();
        const reopened = open();
        expect(reopened.list().map((event) => event.content?.text)).toEqual([repaired, "next"]);
        expect(reopened.list()).toEqual(appended);
        expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a payload that PostgreSQL can read", () => {
    expect(bindPayload("SELECT (:payload)::json->>'text'", { text })).toContain(
      JSON.stringify({ text: repaired }),
    );
  });
});

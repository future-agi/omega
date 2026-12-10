// A conversation's metadata: which keys a person may edit (the server stamps some and puts them back on every save), how
// the edited text is read, and how the list's key = value filter reaches the server's `metadata` query.
import { describe, expect, it } from "vitest";
import { editableMetadata, metadataLines, parseMetadataEdit, STAMP_KEY } from "./thread-metadata.js";
import { filtersActive, NO_FILTERS, threadQuery } from "./thread-words.js";

const stamped = { team: "a", tenant: "acme", [STAMP_KEY]: ["tenant"], note: { deep: [1, 2] } };

describe("what a person may edit", () => {
  it("leaves out the stamp key and every key it lists", () => {
    expect(editableMetadata(stamped)).toEqual({ team: "a", note: { deep: [1, 2] } });
    expect(editableMetadata({})).toEqual({});
    expect(editableMetadata({ team: "a", [STAMP_KEY]: "not a list" })).toEqual({ team: "a" });
    // A list that is not all strings stamps nothing, as the server reads it: every other key stays editable.
    expect(editableMetadata({ team: "a", tenant: "x", [STAMP_KEY]: ["tenant", 3] })).toEqual({ team: "a", tenant: "x" });
  });

  it("lists every key but the stamp key, a server-set one marked", () => {
    expect(metadataLines(stamped)).toEqual([
      { key: "team", text: "a", locked: false },
      { key: "tenant", text: "acme", locked: true },
      { key: "note", text: '{"deep":[1,2]}', locked: false }
    ]);
    expect(metadataLines({})).toEqual([]);
  });

  it("shows a string that reads as JSON in quotes, so it differs from the number, and other strings as written", () => {
    const lines = metadataLines({ a: "3", b: "true", c: "null", d: 3, e: "ada", f: "" });
    expect(lines.map((line) => line.text)).toEqual(['"3"', '"true"', '"null"', "3", "ada", ""]);
  });

  it("reads edited text as a JSON object and says in one line why it is refused", () => {
    expect(parseMetadataEdit('{ "team": "b" }', stamped)).toEqual({ ok: true, metadata: { team: "b" } });
    expect(parseMetadataEdit("{}", stamped)).toEqual({ ok: true, metadata: {} });
    for (const text of ["", "[1]", "3", "null", '"x"', "{"]) {
      const refused = parseMetadataEdit(text, stamped);
      expect(refused.ok, text).toBe(false);
      if (!refused.ok) expect(refused.message).toMatch(/^Metadata must be a JSON object/);
    }
    expect(parseMetadataEdit('{ "tenant": "other" }', stamped)).toEqual({ ok: false, message: "tenant is set by the server and cannot be changed." });
    expect(parseMetadataEdit(`{ "${STAMP_KEY}": [] }`, stamped)).toEqual({ ok: false, message: `${STAMP_KEY} is set by the server and cannot be changed.` });
  });
});

describe("the list's metadata filter", () => {
  const filters = { ...NO_FILTERS, metadataKey: "team", metadataValue: "a" };
  it("is sent as the server's metadata query, with the other filters", () => {
    expect(threadQuery("support", filters)).toMatchObject({ entry: "support", metadata: '{"team":"a"}' });
    expect(threadQuery("support", { ...filters, search: " ada " })).toMatchObject({ search: "ada", metadata: '{"team":"a"}' });
  });
  it("reads a value that is JSON as that value, and other text as text", () => {
    expect(threadQuery("s", { ...filters, metadataKey: "n", metadataValue: "3" }).metadata).toBe('{"n":3}');
    expect(threadQuery("s", { ...filters, metadataKey: "ok", metadataValue: "true" }).metadata).toBe('{"ok":true}');
    expect(threadQuery("s", { ...filters, metadataKey: "name", metadataValue: "ada lovelace" }).metadata).toBe('{"name":"ada lovelace"}');
  });
  it("needs a key; without one nothing is sent and no filter is in use", () => {
    expect(threadQuery("s", { ...NO_FILTERS, metadataValue: "a" })).not.toHaveProperty("metadata");
    expect(threadQuery("s", NO_FILTERS)).not.toHaveProperty("metadata");
    expect(filtersActive(NO_FILTERS)).toBe(false);
    expect(filtersActive({ ...NO_FILTERS, metadataValue: "a" })).toBe(false);
    expect(filtersActive(filters)).toBe(true);
  });
});

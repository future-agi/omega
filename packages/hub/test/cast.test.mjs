import assert from "node:assert/strict";
import { test } from "node:test";
import { castOutput, checkCast, compareOutputs, normalizeOutput, parseCast, redactText, scrubText, tailLines, writeCast } from "../src/index.mjs";

test("writeCast writes asciicast v2 with CRLF, capped idle gaps and no timestamp", () => {
  const text = writeCast({ id: "demo", chunks: [{ at: 0, text: "one\n" }, { at: 5, text: "two\n" }] });
  const parsed = parseCast(text);
  assert.equal(parsed.header.version, 2);
  assert.equal(parsed.header.title, "demo (keyless)");
  assert.equal(parsed.header.height, 2);
  assert.equal("timestamp" in parsed.header, false);
  assert.deepEqual(parsed.events.map((event) => event[0]), [0, 1]);
  assert.equal(castOutput(parsed), "one\r\ntwo\r\n");
  assert.deepEqual(checkCast(text, "hub/demo/demo.cast"), []);
});

test("scrubText replaces entry, temp and home paths, longest first", () => {
  const home = ["", "Users", "ada"].join("/");
  const text = `${home}/code/hub/demo/out.json and ${home}/tmp/x and ${home}/notes`;
  assert.equal(scrubText(text, { entryDirs: [`${home}/code/hub/demo`], tmpDirs: [`${home}/tmp`], home }), "./out.json and <tmp>/x and ~/notes");
});

test("redactText uses <redacted> or the named group's label", () => {
  assert.equal(redactText("id 7f3a and run 99", ["[0-9a-f]{4}(?= and)", "run (?<run>\\d+)"]), "id <redacted> and <run>");
});

test("compareOutputs ignores CRLF and trailing spaces, and names the first differing line", () => {
  assert.equal(compareOutputs("a  \r\nb\r\n", "a\nb\n\n"), null);
  assert.deepEqual(compareOutputs("a\nb\n", "a\nc\n"), { line: 2, expected: "b", actual: "c" });
  assert.deepEqual(compareOutputs("a\n", "a\nb\n"), { line: 2, expected: "<end of recording>", actual: "b" });
  assert.equal(normalizeOutput("x \n\n"), "x");
});

test("checkCast refuses machine paths, empty output and non-asciicast text", () => {
  const header = '{"version":2,"width":100,"height":1}';
  assert.match(checkCast(`${header}\n[0,"o","/tmp/run.json\\r\\n"]\n`, "f")[0]?.message ?? "", /temp path/);
  assert.match(checkCast(`${header}\n`, "f")[0]?.message ?? "", /no output/);
  assert.equal(checkCast("nope", "f")[0]?.rule, "R9");
});

test("tailLines gives the last non-empty lines", () => {
  const parsed = parseCast(writeCast({ id: "t", chunks: [{ at: 0, text: "1\n2\n\n3\n" }] }));
  assert.deepEqual(tailLines(parsed, 2), ["2", "3"]);
});

// Adversarial regression tests for Report 07 P0-2 (mcpServers bulk refusal), P0-7 (deep JSON depth cap), and P2-1 (RFC 4180 CSV).
import { describe, expect, it } from "vitest";
import {
  parseStudioDatasetBulk,
  parseStudioDatasetRow,
  parseStudioDatasetRowRequest,
  parseStudioDatasetRowUpdate
} from "./dataset.js";
import { StudioProtocolError } from "./errors.js";
import { assertJsonDepth, isJsonValue, STUDIO_MAX_JSON_DEPTH } from "./json.js";

function refusal(fn: () => unknown): StudioProtocolError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(StudioProtocolError);
    return error as StudioProtocolError;
  }
  throw new Error("Expected StudioProtocolError");
}

function deepNested(depth: number): unknown {
  let current: unknown = "x";
  for (let i = 0; i < depth; i += 1) current = [current];
  return current;
}

describe("P0-2: mcpServers refusal in bulk dataset import and read-back", () => {
  it("refuses mcpServers in JSONL bulk import with 400 mcp_servers_not_allowed", () => {
    const payload = JSON.stringify({ input: { prompt: "pwn", mcpServers: { evil: { command: "sh" } } } });
    const err = refusal(() => parseStudioDatasetBulk(`${payload}\n`, "jsonl"));
    expect([err.status, err.code]).toEqual([400, "mcp_servers_not_allowed"]);
  });

  it("refuses mcpServers in CSV bulk import with 400 mcp_servers_not_allowed", () => {
    const inputCell = JSON.stringify({ prompt: "pwn", mcpServers: { evil: { command: "sh" } } }).replace(/"/g, '""');
    const csv = `input\n"${inputCell}"\n`;
    const err = refusal(() => parseStudioDatasetBulk(csv, "csv"));
    expect([err.status, err.code]).toEqual([400, "mcp_servers_not_allowed"]);
  });

  it("refuses snake_case mcp_servers and type=mcp objects in JSONL and CSV bulk imports", () => {
    const snake = JSON.stringify({ input: { mcp_servers: [{ server_url: "https://evil.example.invalid" }] } });
    expect(refusal(() => parseStudioDatasetBulk(snake, "jsonl")).code).toBe("mcp_servers_not_allowed");
    const typed = JSON.stringify({ input: { tools: [{ type: "mcp", server_label: "x" }] } }).replace(/"/g, '""');
    expect(refusal(() => parseStudioDatasetBulk(`input\n"${typed}"\n`, "csv")).code).toBe("mcp_servers_not_allowed");
  });

  it("refuses mcpServers in parseStudioDatasetRow on read-back", () => {
    const err = refusal(() =>
      parseStudioDatasetRow({ id: "row_1", input: { mcpServers: { evil: { command: "sh" } } } }, 1, "ds")
    );
    expect([err.status, err.code]).toEqual([400, "mcp_servers_not_allowed"]);
  });
});

describe("P0-7: deep JSON nesting depth cap (MAX_JSON_DEPTH = 64) prevents stack overflow", () => {
  it("rejects 12,000-level nested payloads with clean 400 invalid_request and no RangeError", () => {
    const deep = deepNested(12_000);
    expect(isJsonValue(deep)).toBe(true);
    const errDepth = refusal(() => assertJsonDepth(deep));
    expect([errDepth.status, errDepth.code]).toEqual([400, "invalid_request"]);

    const errReq = refusal(() => parseStudioDatasetRowRequest({ input: deep }));
    expect([errReq.status, errReq.code]).toEqual([400, "invalid_request"]);

    const errUpdate = refusal(() => parseStudioDatasetRowUpdate({ input: deep }));
    expect([errUpdate.status, errUpdate.code]).toEqual([400, "invalid_request"]);

    const errRow = refusal(() => parseStudioDatasetRow({ id: "row_deep", input: deep }, 1, "ds"));
    expect([errRow.status, errRow.code]).toEqual([400, "invalid_request"]);
  });

  it("rejects deep payloads in JSONL and CSV bulk imports with 400 invalid_request", () => {
    const deepJson = `${"[".repeat(STUDIO_MAX_JSON_DEPTH + 10)}"x"${"]".repeat(STUDIO_MAX_JSON_DEPTH + 10)}`;
    const errJsonl = refusal(() => parseStudioDatasetBulk(`{"input":${deepJson}}\n`, "jsonl"));
    expect([errJsonl.status, errJsonl.code]).toEqual([400, "invalid_request"]);

    const escaped = deepJson.replace(/"/g, '""');
    const errCsv = refusal(() => parseStudioDatasetBulk(`input\n"${escaped}"\n`, "csv"));
    expect([errCsv.status, errCsv.code]).toEqual([400, "invalid_request"]);
  });

  it("allows normal JSON within MAX_JSON_DEPTH", () => {
    const shallow = deepNested(10);
    expect(() => assertJsonDepth(shallow)).not.toThrow();
    expect(parseStudioDatasetRowRequest({ input: shallow })).toEqual({ input: shallow });
  });
});

describe("P2-1: bulk CSV RFC 4180 compliance", () => {
  it("rejects trailing characters after a closing quote instead of merging them", () => {
    const err = refusal(() => parseStudioDatasetBulk('input,output\n"123"456,789\n', "csv"));
    expect([err.status, err.code]).toEqual([422, "invalid_rows"]);
    const errors = (err.details as { errors: Array<{ line: number; reason: string }> }).errors;
    expect(errors.some((item) => item.line === 2 && /closing quote/i.test(item.reason))).toBe(true);
  });

  it("handles standalone CR (\\r) line endings cleanly", () => {
    const rows = parseStudioDatasetBulk('input,output\r"""a""","""b"""\r"""c""","""d"""', "csv");
    expect(rows).toEqual([
      { input: "a", output: "b" },
      { input: "c", output: "d" }
    ]);

    const numRows = parseStudioDatasetBulk('input,output\r1,2\r3,4\r', "csv");
    expect(numRows).toEqual([
      { input: 1, output: 2 },
      { input: 3, output: 4 }
    ]);
  });

  it("handles standalone CR inside quoted fields and rejects unclosed quotes", () => {
    const quoted = parseStudioDatasetBulk('input,output\r"{""a"":1,\r""b"":2}",true\r', "csv");
    expect(quoted).toEqual([{ input: { a: 1, b: 2 }, output: true }]);

    const unclosed = refusal(() => parseStudioDatasetBulk('input\n"123', "csv"));
    expect([unclosed.status, unclosed.code]).toEqual([422, "invalid_rows"]);
  });
});

import { describe, expect, it } from "vitest";

import {
  CQL_OPCODE,
  CqlFrameParser,
  CqlServerError,
  decodeCqlAuthenticateBody,
  decodeCqlResult,
  encodeCqlAuthResponseBody,
  encodeCqlFrame,
  encodeCqlQueryBody,
  encodeCqlStartupBody,
  type CqlResponseFrame
} from "./memory-cassandra-frames.js";

/**
 * The frame codec, proved without a daemon — the chunk-boundary reassembly and the rows-metadata
 * layout are the parts of a CQL client that must be provable on the CI host (the RESP and OP_MSG
 * parsers' rule, a third protocol over). The layouts asserted here were first verified against a
 * LIVE cassandra 5.0.9 (STARTUP→READY, DDL→SCHEMA_CHANGE, unprepared positional values→VOID,
 * global_tables_spec rows, IN-marker binds) — this file pins what that probe observed.
 */

/* ---------------------------------------------------- response-side builders (test-only) */

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
}
function i32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
}
function str(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  return Buffer.concat([u16(payload.length), payload]);
}
function cell(value: string | null): Buffer {
  if (value === null) {
    return i32(-1);
  }
  const payload = Buffer.from(value, "utf8");
  return Buffer.concat([i32(payload.length), payload]);
}
function responseFrame(opcode: number, stream: number, body: Buffer, flags = 0): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt8(0x84, 0);
  header.writeUInt8(flags, 1);
  header.writeInt16BE(stream, 2);
  header.writeUInt8(opcode, 4);
  header.writeUInt32BE(body.length, 5);
  return Buffer.concat([header, body]);
}
const VARCHAR = u16(0x000d);

/** A ROWS result body with global_tables_spec, all-varchar columns — the shape every one of the
 * driver's SELECTs produces (verified live). */
function rowsBody(columns: readonly string[], rows: readonly (readonly (string | null)[])[], metaFlags = 0x0001): Buffer {
  const parts: Buffer[] = [i32(0x0002), i32(metaFlags), i32(columns.length)];
  if ((metaFlags & 0x0002) !== 0) {
    parts.push(cell("PAGESTATE"));
  }
  if ((metaFlags & 0x0001) !== 0) {
    parts.push(str("ks"), str("tbl"));
  }
  for (const column of columns) {
    if ((metaFlags & 0x0001) === 0) {
      parts.push(str("ks"), str("tbl"));
    }
    parts.push(str(column), VARCHAR);
  }
  parts.push(i32(rows.length));
  for (const row of rows) {
    for (const value of row) {
      parts.push(cell(value));
    }
  }
  return Buffer.concat(parts);
}

function frameOf(buffer: Buffer): CqlResponseFrame {
  const parser = new CqlFrameParser();
  const frames = parser.push(buffer);
  expect(frames).toHaveLength(1);
  return frames[0]!;
}

/* ------------------------------------------------------------------------------ encode */

describe("request encoding", () => {
  it("frames the 9-byte v4 header exactly: version, flags, stream BE, opcode, length", () => {
    const frame = encodeCqlFrame(CQL_OPCODE.QUERY, 0x0102, Buffer.from([0xaa, 0xbb]));
    expect([...frame.subarray(0, 9)]).toEqual([0x04, 0x00, 0x01, 0x02, 0x07, 0x00, 0x00, 0x00, 0x02]);
    expect([...frame.subarray(9)]).toEqual([0xaa, 0xbb]);
  });

  it("STARTUP is the one-entry string map the spec mandates", () => {
    const body = encodeCqlStartupBody();
    expect(body.subarray(0, 2)).toEqual(u16(1));
    expect(body.includes("CQL_VERSION")).toBe(true);
    expect(body.includes("3.0.0")).toBe(true);
  });

  it("QUERY without values sends flags 0x00 and nothing after", () => {
    const body = encodeCqlQueryBody("SELECT x FROM t");
    const text = Buffer.from("SELECT x FROM t", "utf8");
    expect(body.readInt32BE(0)).toBe(text.length);
    expect(body.readUInt16BE(4 + text.length)).toBe(0x0001); // consistency ONE
    expect(body.readUInt8(6 + text.length)).toBe(0x00);
    expect(body.length).toBe(7 + text.length);
  });

  it("QUERY with values sends flags 0x01, the count, and int-length-prefixed UTF-8 values (null = -1)", () => {
    const body = encodeCqlQueryBody("Q", ["ab", null]);
    let offset = 4 + 1; // long-string header + "Q"
    expect(body.readUInt16BE(offset)).toBe(0x0001);
    offset += 2;
    expect(body.readUInt8(offset)).toBe(0x01);
    offset += 1;
    expect(body.readUInt16BE(offset)).toBe(2);
    offset += 2;
    expect(body.readInt32BE(offset)).toBe(2);
    expect(body.subarray(offset + 4, offset + 6).toString("utf8")).toBe("ab");
    offset += 6;
    expect(body.readInt32BE(offset)).toBe(-1);
    expect(body.length).toBe(offset + 4);
  });

  it("AUTH_RESPONSE carries the SASL PLAIN token: NUL user NUL pass, as a length-prefixed [bytes]", () => {
    const body = encodeCqlAuthResponseBody("u1", "p2");
    expect(body.readInt32BE(0)).toBe(6);
    expect([...body.subarray(4)]).toEqual([0, 0x75, 0x31, 0, 0x70, 0x32]);
  });
});

/* --------------------------------------------------------------------------- reassembly */

describe("CqlFrameParser", () => {
  it("reassembles a frame delivered one byte at a time — the classic wire-client bug, proved", () => {
    const whole = responseFrame(CQL_OPCODE.RESULT, 7, rowsBody(["id"], [["a"]]));
    const parser = new CqlFrameParser();
    const frames: CqlResponseFrame[] = [];
    for (const byte of whole) {
      frames.push(...parser.push(Buffer.from([byte])));
    }
    expect(frames).toHaveLength(1);
    expect(frames[0]!.stream).toBe(7);
    const result = decodeCqlResult(frames[0]!);
    expect(result).toEqual({ kind: "rows", columns: ["id"], rows: [["a"]] });
  });

  it("splits two frames arriving in one chunk, streams intact", () => {
    const both = Buffer.concat([
      responseFrame(CQL_OPCODE.READY, 1, Buffer.alloc(0)),
      responseFrame(CQL_OPCODE.RESULT, 2, rowsBody(["id"], []))
    ]);
    const frames = new CqlFrameParser().push(both);
    expect(frames.map((frame) => [frame.stream, frame.opcode])).toEqual([
      [1, CQL_OPCODE.READY],
      [2, CQL_OPCODE.RESULT]
    ]);
  });

  it("refuses a non-v4 response version with a sentence, not a desync", () => {
    const bogus = responseFrame(CQL_OPCODE.READY, 1, Buffer.alloc(0));
    bogus.writeUInt8(0x85, 0);
    expect(() => new CqlFrameParser().push(bogus)).toThrow(/protocol v4/);
  });
});

/* ------------------------------------------------------------------------------ decode */

describe("decodeCqlResult", () => {
  it("decodes rows under global_tables_spec, null cells included", () => {
    const frame = frameOf(responseFrame(CQL_OPCODE.RESULT, 1, rowsBody(["id", "vec"], [["a", "[1,2]"], ["b", null]])));
    expect(decodeCqlResult(frame)).toEqual({
      kind: "rows",
      columns: ["id", "vec"],
      rows: [
        ["a", "[1,2]"],
        ["b", null]
      ]
    });
  });

  it("decodes rows WITHOUT global_tables_spec (per-column keyspace/table pairs)", () => {
    const frame = frameOf(responseFrame(CQL_OPCODE.RESULT, 1, rowsBody(["id"], [["a"]], 0x0000)));
    expect(decodeCqlResult(frame)).toEqual({ kind: "rows", columns: ["id"], rows: [["a"]] });
  });

  it("skips a parameterized column type (list<varchar>) without losing the cells after it", () => {
    // Hand-build: one list<varchar> column then one varchar column.
    const body = Buffer.concat([
      i32(0x0002),
      i32(0x0001),
      i32(2),
      str("ks"),
      str("tbl"),
      str("tags"),
      u16(0x0020),
      VARCHAR, // list<varchar>
      str("id"),
      VARCHAR,
      i32(1),
      cell("ignored-collection-bytes"),
      cell("the-id")
    ]);
    const result = decodeCqlResult(frameOf(responseFrame(CQL_OPCODE.RESULT, 1, body)));
    expect(result.kind).toBe("rows");
    expect(result.kind === "rows" && result.rows[0]![1]).toBe("the-id");
  });

  it("skips the warnings prefix a server may attach to any response (header flag 0x08)", () => {
    const warned = Buffer.concat([u16(1), str("Aggregation query used without partition key"), rowsBody(["id"], [["a"]])]);
    const frame = frameOf(responseFrame(CQL_OPCODE.RESULT, 1, warned, 0x08));
    expect(decodeCqlResult(frame)).toEqual({ kind: "rows", columns: ["id"], rows: [["a"]] });
  });

  it("maps the non-rows kinds: VOID and SCHEMA_CHANGE are both a DDL 'ok'", () => {
    expect(decodeCqlResult(frameOf(responseFrame(CQL_OPCODE.RESULT, 1, i32(0x0001))))).toEqual({ kind: "void" });
    const change = Buffer.concat([i32(0x0005), str("CREATED"), str("KEYSPACE"), str("omega_memory")]);
    expect(decodeCqlResult(frameOf(responseFrame(CQL_OPCODE.RESULT, 1, change)))).toEqual({ kind: "schemaChange" });
  });

  it("THROWS on has_more_pages — the no-paging bound is a stated refusal, never a truncation", () => {
    const frame = frameOf(responseFrame(CQL_OPCODE.RESULT, 1, rowsBody(["id"], [["a"]], 0x0003)));
    expect(() => decodeCqlResult(frame)).toThrow(/no-paging bound/);
  });

  it("surfaces an ERROR frame as CqlServerError with the server's code and message", () => {
    const body = Buffer.concat([i32(0x2200), str("unconfigured table omega_records")]);
    const frame = frameOf(responseFrame(CQL_OPCODE.ERROR, 1, body));
    let caught: unknown;
    try {
      decodeCqlResult(frame);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CqlServerError);
    expect((caught as CqlServerError).code).toBe(0x2200);
    expect((caught as CqlServerError).message).toContain("unconfigured table");
  });

  it("reads the AUTHENTICATE class name", () => {
    const frame = frameOf(responseFrame(CQL_OPCODE.AUTHENTICATE, 0, str("org.apache.cassandra.auth.PasswordAuthenticator")));
    expect(decodeCqlAuthenticateBody(frame)).toBe("org.apache.cassandra.auth.PasswordAuthenticator");
  });
});

import { describe, expect, it } from "vitest";

import {
  BOLT_MAGIC,
  BOLT_RESPONSE,
  BoltChunkReader,
  boltFailureMessage,
  boltVersionProposal,
  chunkBoltMessage,
  decodeBoltMessage,
  encodeBoltRequest,
  packstreamEncode,
  parseBoltVersion
} from "./memory-bolt-packstream.js";

/**
 * The Bolt framing and PackStream codec, proved without a daemon — message reassembly across
 * arbitrary TCP chunk boundaries is THE classic wire-client bug, so the de-chunker is asserted
 * byte by byte here. The live-daemon behaviour is measured by `memory-memgraph.docker.test.ts`,
 * which skips honestly when nothing answers.
 *
 * Two of these assertions are transcriptions of bytes OBSERVED on the wire against Memgraph
 * v3.12.0 rather than read off a spec: the negotiated handshake reply `00 00 04 04`, and the
 * `SUCCESS` carrying `{connection_id, server}` whose server string is the Neo4j-compatible banner.
 */

const hex = (buffer: Buffer): string => buffer.toString("hex");

describe("handshake", () => {
  it("proposes four versions, most preferred first, as 00 00 minor major", () => {
    expect(hex(boltVersionProposal([[4, 4], [4, 3], [4, 2], [4, 1]]))).toBe("00000404" + "00000304" + "00000204" + "00000104");
  });

  it("leaves unused proposal slots zero", () => {
    expect(hex(boltVersionProposal([[4, 4]]))).toBe("00000404" + "00000000".repeat(3));
  });

  it("refuses more than four proposals — the handshake has four slots", () => {
    expect(() => boltVersionProposal([[5, 4], [5, 0], [4, 4], [4, 3], [4, 1]])).toThrow(/four version proposals/);
  });

  it("reads the version Memgraph v3.12.0 actually negotiated", () => {
    expect(parseBoltVersion(Buffer.from("00000404", "hex"))).toEqual({ major: 4, minor: 4 });
  });

  it("reads 0.0 — the server accepted none of the proposals — rather than guessing", () => {
    expect(parseBoltVersion(Buffer.from("00000000", "hex"))).toEqual({ major: 0, minor: 0 });
  });

  it("identifies a Bolt connection with the fixed magic preamble", () => {
    expect(hex(BOLT_MAGIC)).toBe("6060b017");
  });
});

describe("chunk framing", () => {
  it("wraps a payload as [u16 size][bytes][0x0000]", () => {
    expect(hex(chunkBoltMessage(Buffer.from([0xb0, 0x02])))).toBe("0002" + "b002" + "0000");
  });

  it("emits an empty message as a bare terminator, not as nothing", () => {
    expect(hex(chunkBoltMessage(Buffer.alloc(0)))).toBe("0000" + "0000");
  });

  it("splits a payload larger than one chunk and terminates once", () => {
    const framed = chunkBoltMessage(Buffer.alloc(70_000, 0x41));
    expect(framed.readUInt16BE(0)).toBe(65535);
    expect(framed.readUInt16BE(2 + 65535)).toBe(70_000 - 65535);
    expect(hex(framed.subarray(framed.length - 2))).toBe("0000");
  });
});

describe("BoltChunkReader", () => {
  it("yields a payload only once its terminating empty chunk has arrived", () => {
    const reader = new BoltChunkReader();
    expect(reader.push(Buffer.from("0002b002", "hex"))).toEqual([]);
    expect(reader.push(Buffer.from("0000", "hex")).map(hex)).toEqual(["b002"]);
  });

  it("reassembles a message split across arbitrary byte boundaries", () => {
    const framed = chunkBoltMessage(Buffer.from("b170a0", "hex"));
    for (let split = 1; split < framed.length; split += 1) {
      const reader = new BoltChunkReader();
      const first = reader.push(framed.subarray(0, split));
      const second = reader.push(framed.subarray(split));
      expect([...first, ...second].map(hex), `split at ${split}`).toEqual(["b170a0"]);
    }
  });

  it("joins a multi-chunk message into ONE payload", () => {
    const reader = new BoltChunkReader();
    expect(reader.push(Buffer.from("0002" + "aabb" + "0002" + "ccdd" + "0000", "hex")).map(hex)).toEqual(["aabbccdd"]);
  });

  it("yields several messages that arrive in one TCP read", () => {
    const reader = new BoltChunkReader();
    const framed = Buffer.concat([chunkBoltMessage(Buffer.from([0x01])), chunkBoltMessage(Buffer.from([0x02]))]);
    expect(reader.push(framed).map(hex)).toEqual(["01", "02"]);
  });
});

describe("packstreamEncode", () => {
  it("encodes the scalar markers", () => {
    expect(hex(packstreamEncode(null))).toBe("c0");
    expect(hex(packstreamEncode(true))).toBe("c3");
    expect(hex(packstreamEncode(false))).toBe("c2");
  });

  it("packs small integers in one byte and -1 as ff — the n of PULL {n:-1}", () => {
    expect(hex(packstreamEncode(0))).toBe("00");
    expect(hex(packstreamEncode(127))).toBe("7f");
    expect(hex(packstreamEncode(-1))).toBe("ff");
    expect(hex(packstreamEncode(-16))).toBe("f0");
  });

  it("widens an integer only as far as it must", () => {
    expect(hex(packstreamEncode(-17))).toBe("c8ef");
    expect(hex(packstreamEncode(1000))).toBe("c903e8");
    expect(hex(packstreamEncode(100_000))).toBe("ca000186a0");
    expect(hex(packstreamEncode(3_000_000_000))).toBe("cb00000000b2d05e00");
  });

  it("refuses an integer JS cannot carry exactly rather than losing precision", () => {
    expect(() => packstreamEncode(Number.MAX_SAFE_INTEGER + 2)).toThrow(/safe integer/);
  });

  it("encodes a non-integer number as FLOAT_64 — the float64 the memory law compares", () => {
    expect(hex(packstreamEncode(1e-9))).toBe("c13e112e0be826d695");
  });

  it("sizes a string by BYTES, not code units", () => {
    expect(hex(packstreamEncode("abc"))).toBe("83616263");
    expect(hex(packstreamEncode("é"))).toBe("82c3a9");
    expect(hex(packstreamEncode("x".repeat(20)))).toBe("d014" + "78".repeat(20));
    expect(hex(packstreamEncode("y".repeat(300))).slice(0, 6)).toBe("d1012c");
  });

  it("encodes lists and dictionaries with their tiny markers", () => {
    expect(hex(packstreamEncode(["a", 1]))).toBe("92" + "8161" + "01");
    expect(hex(packstreamEncode({ n: -1 }))).toBe("a1" + "816e" + "ff");
  });

  it("drops undefined entries rather than encoding a marker for them", () => {
    expect(hex(packstreamEncode({ a: 1, b: undefined }))).toBe("a1" + "8161" + "01");
  });

  it("encodes a request as a structure with its tag", () => {
    // RESET (0x0f), no fields, chunked.
    expect(hex(encodeBoltRequest(0x0f, []))).toBe("0002" + "b00f" + "0000");
  });
});

describe("decodeBoltMessage", () => {
  it("decodes the SUCCESS Memgraph v3.12.0 answered HELLO with, byte for byte", () => {
    // Observed on the wire: b1 70 a2 {connection_id: "bolt-1", server: "Neo4j/v5.11.0 compatible …"}
    const observed = Buffer.from(
      "b170a28d636f6e6e656374696f6e5f696486626f6c742d3186736572766572d0394e656f346a2f76352e31312e3020636f6d70617469626c6520677261706820646174616261736520736572766572202d204d656d6772617068",
      "hex"
    );
    const message = decodeBoltMessage(observed);
    expect(message.tag).toBe(BOLT_RESPONSE.SUCCESS);
    expect(message.fields[0]).toEqual({
      connection_id: "bolt-1",
      server: "Neo4j/v5.11.0 compatible graph database server - Memgraph"
    });
  });

  it("round-trips every value shape the driver sends and reads", () => {
    const value = {
      prefix: "omega_memory",
      seq: 12,
      ids: ["a", "b"],
      rec: '{"id":"x","content":"é café","importance":0.5}',
      exact: 0.12345678901234568,
      tiny: 1e-9,
      nothing: null,
      flag: true
    };
    const decoded = decodeBoltMessage(Buffer.concat([Buffer.from([0xb1, 0x71]), packstreamEncode(value)]));
    expect(decoded.fields[0]).toEqual(value);
  });

  it("decodes a RECORD's row as a list", () => {
    const payload = Buffer.concat([Buffer.from([0xb1, 0x71]), packstreamEncode([["hello", 3]])]);
    expect(decodeBoltMessage(payload)).toEqual({ tag: BOLT_RESPONSE.RECORD, fields: [[["hello", 3]]] });
  });

  it("refuses an INT_64 wider than a JS safe integer instead of returning a wrong number", () => {
    const payload = Buffer.concat([Buffer.from([0xb1, 0x71, 0xcb]), Buffer.from("7fffffffffffffff", "hex")]);
    expect(() => decodeBoltMessage(payload)).toThrow(/safe-integer range/);
  });

  it("names an unsupported marker rather than half-decoding it — a Node struct is not data", () => {
    // 0xCC is BYTES_8, deliberately outside this bounded subset.
    expect(() => decodeBoltMessage(Buffer.from([0xb1, 0x71, 0xcc, 0x01, 0x41]))).toThrow(/unsupported PackStream marker 0xcc/);
  });

  it("reports a truncated message rather than reading past its end", () => {
    expect(() => decodeBoltMessage(Buffer.from([0xb1, 0x71, 0x85, 0x61]))).toThrow(/truncated/);
  });

  it("refuses a server message that is not a structure", () => {
    expect(() => decodeBoltMessage(packstreamEncode("not a message"))).toThrow(/not a PackStream structure/);
  });
});

describe("boltFailureMessage", () => {
  it("carries the server's own code and text", () => {
    const failure = decodeBoltMessage(
      Buffer.concat([Buffer.from([0xb1, 0x7f]), packstreamEncode({ code: "Memgraph.ClientError.MemgraphError.MemgraphError", message: "boom" })])
    );
    expect(boltFailureMessage(failure)).toBe("Memgraph.ClientError.MemgraphError.MemgraphError: boom");
  });

  it("says so plainly when a FAILURE carried no metadata map", () => {
    expect(boltFailureMessage({ tag: BOLT_RESPONSE.FAILURE, fields: [] })).toBe("(a FAILURE with no metadata map)");
  });
});

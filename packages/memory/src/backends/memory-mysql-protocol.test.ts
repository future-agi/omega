import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  MYSQL_CAPABILITY,
  MySqlPacketParser,
  cachingSha2Scramble,
  cleartextPasswordResponse,
  decodeColumnDefinitionName,
  decodeMySqlError,
  decodeMySqlHandshake,
  decodeOkAffectedRows,
  decodeTextRow,
  encodeLenEncInt,
  encodeMySqlHandshakeResponse,
  encodeMySqlPacket,
  encodeMySqlSslRequest,
  hexLiteral,
  isEofPacket,
  isErrPacket,
  mysqlClientCapabilities,
  nativePasswordScramble,
  readLenEncInt,
  readLenEncString
} from "./memory-mysql-protocol.js";

const sha1 = (input: Buffer): Buffer => createHash("sha1").update(input).digest();
const sha256 = (input: Buffer): Buffer => createHash("sha256").update(input).digest();
const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((byte, i) => byte ^ (b[i % b.length] ?? 0)));

describe("mysql packet framing", () => {
  it("writes the 3-byte little-endian length and the sequence id", () => {
    const framed = encodeMySqlPacket(Buffer.from([0xaa, 0xbb]), 7);
    expect(framed.readUIntLE(0, 3)).toBe(2);
    expect(framed.readUInt8(3)).toBe(7);
    expect([...framed.subarray(4)]).toEqual([0xaa, 0xbb]);
  });

  it("splits a payload at 0xffffff and appends the empty terminator on an exact multiple", () => {
    const exact = encodeMySqlPacket(Buffer.alloc(0xff_ff_ff), 0);
    // one full packet (4 + 0xffffff) plus a bare 4-byte header carrying length 0
    expect(exact.length).toBe(4 + 0xff_ff_ff + 4);
    expect(exact.readUIntLE(4 + 0xff_ff_ff, 3)).toBe(0);
    expect(exact.readUInt8(4 + 0xff_ff_ff + 3)).toBe(1);
  });

  it("reassembles a split payload into ONE logical packet", () => {
    const parser = new MySqlPacketParser();
    const payload = Buffer.alloc(0xff_ff_ff + 10, 0x41);
    const packets = parser.push(encodeMySqlPacket(payload, 0));
    expect(packets).toHaveLength(1);
    expect(packets[0]?.payload.length).toBe(payload.length);
  });

  it("yields nothing until a whole packet has arrived, across arbitrary chunk boundaries", () => {
    const parser = new MySqlPacketParser();
    const framed = encodeMySqlPacket(Buffer.from("hello world", "utf8"), 3);
    expect(parser.push(framed.subarray(0, 2))).toEqual([]);
    expect(parser.push(framed.subarray(2, 6))).toEqual([]);
    const done = parser.push(framed.subarray(6));
    expect(done).toHaveLength(1);
    expect(done[0]?.payload.toString("utf8")).toBe("hello world");
  });

  it("reset() drops buffered bytes — the TLS-upgrade requirement", () => {
    const parser = new MySqlPacketParser();
    parser.push(encodeMySqlPacket(Buffer.from("x"), 0).subarray(0, 3));
    parser.reset();
    // Without the reset the leftover 3 bytes would prefix (and corrupt) the next frame.
    const after = parser.push(encodeMySqlPacket(Buffer.from("y"), 0));
    expect(after).toHaveLength(1);
    expect(after[0]?.payload.toString("utf8")).toBe("y");
  });
});

describe("mysql length-encoded types", () => {
  it("round-trips every integer width", () => {
    for (const value of [0, 1, 250, 251, 0xff_ff, 0x1_00_00, 0xff_ff_ff, 0x1_00_00_00]) {
      expect(readLenEncInt(encodeLenEncInt(value), 0).value).toBe(value);
    }
  });

  it("reports the 0xfb NULL marker as -1, distinctly from an empty string", () => {
    expect(readLenEncInt(Buffer.from([0xfb]), 0).value).toBe(-1);
    expect(readLenEncString(Buffer.from([0xfb]), 0).value).toBeUndefined();
    expect(readLenEncString(Buffer.from([0x00]), 0).value?.length).toBe(0);
  });
});

describe("hexLiteral", () => {
  it("emits a literal with no escapable character, whatever the value contains", () => {
    for (const value of ["'; DROP TABLE t; --", "back\\slash", "new\nline", "\0nul", "é🧪", ""]) {
      const literal = hexLiteral(value);
      expect(literal).toMatch(/^X'[0-9a-f]*'$/);
      expect(Buffer.from(literal.slice(2, -1), "hex").toString("utf8")).toBe(value);
    }
  });
});

describe("mysql handshake decoding", () => {
  /** A protocol-10 handshake shaped exactly as MySQL 8 sends it. */
  function handshakePayload(plugin: string, nonce: Buffer): Buffer {
    const capabilities = MYSQL_CAPABILITY.PROTOCOL_41 | MYSQL_CAPABILITY.SECURE_CONNECTION | MYSQL_CAPABILITY.PLUGIN_AUTH | MYSQL_CAPABILITY.SSL;
    const head = Buffer.concat([
      Buffer.from([10]),
      Buffer.from("8.4.11\0", "utf8"),
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(42);
        return b;
      })(),
      nonce.subarray(0, 8),
      Buffer.from([0x00])
    ]);
    const lower = Buffer.alloc(2);
    lower.writeUInt16LE(capabilities & 0xffff);
    const upper = Buffer.alloc(2);
    upper.writeUInt16LE((capabilities >>> 16) & 0xffff);
    return Buffer.concat([
      head,
      lower,
      Buffer.from([45]), // charset
      Buffer.from([0x02, 0x00]), // status
      upper,
      Buffer.from([nonce.length + 1]), // auth_plugin_data_len, INCLUDING the trailing NUL
      Buffer.alloc(10),
      nonce.subarray(8),
      Buffer.from([0x00]), // the terminator that is NOT part of the nonce
      Buffer.from(`${plugin}\0`, "utf8")
    ]);
  }

  it("joins both halves of the nonce and STRIPS the trailing NUL", () => {
    const nonce = Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1));
    const decoded = decodeMySqlHandshake(handshakePayload("caching_sha2_password", nonce));
    expect(decoded.serverVersion).toBe("8.4.11");
    expect(decoded.connectionId).toBe(42);
    expect(decoded.authPlugin).toBe("caching_sha2_password");
    // 20 bytes, not 21 — a 21-byte scramble hashes to the wrong answer and reads as a bad password.
    expect(decoded.authData.length).toBe(20);
    expect([...decoded.authData]).toEqual([...nonce]);
  });

  it("refuses a protocol version it does not speak, rather than misparsing it", () => {
    expect(() => decodeMySqlHandshake(Buffer.from([9, 0x00]))).toThrow(/unsupported protocol version 9/);
  });

  it("never advertises CLIENT_DEPRECATE_EOF", () => {
    const capabilities = mysqlClientCapabilities({ database: "d", ssl: true });
    expect(capabilities & MYSQL_CAPABILITY.DEPRECATE_EOF).toBe(0);
    expect(capabilities & MYSQL_CAPABILITY.SSL).toBe(MYSQL_CAPABILITY.SSL);
    expect(capabilities & MYSQL_CAPABILITY.CONNECT_WITH_DB).toBe(MYSQL_CAPABILITY.CONNECT_WITH_DB);
    expect(mysqlClientCapabilities({ ssl: false }) & MYSQL_CAPABILITY.CONNECT_WITH_DB).toBe(0);
  });

  it("encodes the SSLRequest as exactly 32 bytes", () => {
    expect(encodeMySqlSslRequest(mysqlClientCapabilities({ ssl: true })).length).toBe(32);
  });

  it("encodes a handshake response with a length-encoded auth response", () => {
    const response = encodeMySqlHandshakeResponse({
      capabilities: mysqlClientCapabilities({ database: "omega_memory", ssl: false }),
      username: "omega",
      authResponse: Buffer.alloc(32, 7),
      database: "omega_memory",
      authPlugin: "caching_sha2_password"
    });
    expect(response.subarray(32).toString("utf8").startsWith("omega\0")).toBe(true);
    expect(response.readUInt8(38)).toBe(32); // the lenenc length of the auth response
    expect(response.toString("utf8")).toContain("omega_memory\0");
    expect(response.toString("utf8")).toContain("caching_sha2_password\0");
  });
});

describe("mysql auth scrambles", () => {
  const nonce = Buffer.from(Array.from({ length: 20 }, (_, i) => (i * 7 + 3) & 0xff));

  it("mysql_native_password is SHA1(p) XOR SHA1(nonce + SHA1(SHA1(p)))", () => {
    const password = "omega-conformance";
    const stage1 = sha1(Buffer.from(password, "utf8"));
    const expected = xor(stage1, sha1(Buffer.concat([nonce, sha1(stage1)])));
    expect([...nativePasswordScramble(password, nonce)]).toEqual([...expected]);
    expect(nativePasswordScramble(password, nonce).length).toBe(20);
  });

  it("caching_sha2_password fast path is SHA256(p) XOR SHA256(SHA256(SHA256(p)) + nonce)", () => {
    const password = "omega-conformance";
    const stage1 = sha256(Buffer.from(password, "utf8"));
    const expected = xor(stage1, sha256(Buffer.concat([sha256(stage1), nonce])));
    expect([...cachingSha2Scramble(password, nonce)]).toEqual([...expected]);
    expect(cachingSha2Scramble(password, nonce).length).toBe(32);
  });

  it("an empty password sends an EMPTY response, never a hash of nothing", () => {
    expect(nativePasswordScramble("", nonce).length).toBe(0);
    expect(cachingSha2Scramble("", nonce).length).toBe(0);
  });

  it("the cleartext response is NUL-terminated (and is only ever sent over TLS)", () => {
    const response = cleartextPasswordResponse("pw");
    expect(response.toString("utf8")).toBe("pw\0");
  });
});

describe("mysql result decoding", () => {
  it("distinguishes an EOF packet from a row whose first field carries an 8-byte length", () => {
    expect(isEofPacket(Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]))).toBe(true);
    // 0xfe leading a 9+ byte payload is a length-encoded integer, NOT an end of result set.
    expect(isEofPacket(Buffer.concat([Buffer.from([0xfe]), Buffer.alloc(9)]))).toBe(false);
  });

  it("decodes an ERR packet with its code and SQLSTATE", () => {
    const payload = Buffer.concat([
      Buffer.from([0xff]),
      (() => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(1045);
        return b;
      })(),
      Buffer.from("#28000Access denied for user 'omega'", "utf8")
    ]);
    expect(isErrPacket(payload)).toBe(true);
    expect(decodeMySqlError(payload).message).toBe("mysql: server error 1045 (28000): Access denied for user 'omega'");
  });

  it("reads affected rows out of an OK packet", () => {
    expect(decodeOkAffectedRows(Buffer.from([0x00, 0x03, 0x00, 0x02, 0x00, 0x00, 0x00]))).toBe(3);
  });

  it("reads the column name as the fifth length-encoded string of a ColumnDefinition41", () => {
    const strings = ["def", "omega_memory", "t", "t", "record", "record"];
    const payload = Buffer.concat(
      strings.map((value) => Buffer.concat([encodeLenEncInt(Buffer.byteLength(value)), Buffer.from(value, "utf8")]))
    );
    expect(decodeColumnDefinitionName(payload)).toBe("record");
  });

  it("decodes a text row, keeping SQL NULL distinct from the empty string", () => {
    const payload = Buffer.concat([
      encodeLenEncInt(2),
      Buffer.from("ab", "utf8"),
      Buffer.from([0xfb]), // NULL
      encodeLenEncInt(0) // the EMPTY string
    ]);
    const fields = decodeTextRow(payload, 3);
    expect(fields[0]?.toString("utf8")).toBe("ab");
    expect(fields[1]).toBeUndefined();
    expect(fields[2]?.length).toBe(0);
  });
});

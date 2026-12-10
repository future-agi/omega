import { describe, expect, it } from "vitest";

import { RespReplyParser, encodeRespCommand } from "./memory-redis-client.js";

/**
 * The RESP2 parser, proved without a daemon — chunk boundaries are THE classic RESP client bug
 * (length-prefixed bulk strings split mid-buffer), so the parser's rewind-and-resume behaviour is
 * asserted here byte by byte. The live-daemon behaviour (pipelining order, ~1MB HGETALL) is
 * measured by `memory-redis.docker.test.ts`, which skips honestly when no daemon answers.
 */

function feed(parser: RespReplyParser, text: string): unknown[] {
  return parser.push(Buffer.from(text));
}

describe("encodeRespCommand", () => {
  it("encodes a command as an array of length-prefixed bulk strings", () => {
    expect(encodeRespCommand(["HGET", "key", "field"]).toString()).toBe("*3\r\n$4\r\nHGET\r\n$3\r\nkey\r\n$5\r\nfield\r\n");
  });

  it("uses byte length, not code-unit length, for non-ASCII payloads", () => {
    const encoded = encodeRespCommand(["SET", "k", "héllo"]).toString();
    expect(encoded).toContain(`$${Buffer.byteLength("héllo")}\r\nhéllo\r\n`);
  });
});

describe("RespReplyParser", () => {
  it("parses the five RESP2 reply types", () => {
    const parser = new RespReplyParser();
    expect(feed(parser, "+OK\r\n")).toEqual(["OK"]);
    expect(feed(parser, ":42\r\n")).toEqual([42]);
    expect(feed(parser, "$5\r\nhello\r\n")).toEqual(["hello"]);
    expect(feed(parser, "$-1\r\n")).toEqual([null]);
    expect(feed(parser, "*2\r\n$1\r\na\r\n:7\r\n")).toEqual([["a", 7]]);
  });

  it("carries an error reply as a value the client rejects with", () => {
    const parser = new RespReplyParser();
    const [reply] = feed(parser, "-ERR wrong number of arguments\r\n");
    expect(reply).toMatchObject({ message: "ERR wrong number of arguments" });
  });

  it("resumes a bulk string split mid-payload across pushes", () => {
    const parser = new RespReplyParser();
    expect(feed(parser, "$10\r\nhel")).toEqual([]);
    expect(feed(parser, "lo wo")).toEqual([]);
    expect(feed(parser, "rld\r\n")).toEqual(["hello world".slice(0, 10)]);
  });

  it("resumes when the split lands inside the length header itself", () => {
    const parser = new RespReplyParser();
    expect(feed(parser, "$1")).toEqual([]);
    expect(feed(parser, "1\r\nhello world\r\n")).toEqual(["hello world"]);
  });

  it("resumes an array whose elements arrive one byte at a time", () => {
    const parser = new RespReplyParser();
    const wire = "*3\r\n$1\r\na\r\n$-1\r\n:5\r\n";
    const replies: unknown[] = [];
    for (const char of wire) {
      replies.push(...feed(parser, char));
    }
    expect(replies).toEqual([["a", null, 5]]);
  });

  it("yields multiple pipelined replies from one chunk, in order", () => {
    const parser = new RespReplyParser();
    expect(feed(parser, "+OK\r\n:1\r\n$2\r\nab\r\n")).toEqual(["OK", 1, "ab"]);
  });

  it("round-trips full float64 precision through a bulk string", () => {
    const parser = new RespReplyParser();
    const exact = JSON.stringify([0.12345678901234568, 1e-9]);
    const [reply] = feed(parser, `$${exact.length}\r\n${exact}\r\n`);
    expect(reply).toBe(exact);
  });

  it("throws on a RESP3 type rather than desynchronising silently", () => {
    const parser = new RespReplyParser();
    expect(() => feed(parser, "%1\r\n")).toThrow(/RESP2 expected/);
  });
});

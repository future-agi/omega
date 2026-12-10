import { describe, expect, it } from "vitest";
import {
  AwsEventStreamDecoder,
  awsEventStreamCrc32,
  encodeAwsEventStreamMessage,
  readAwsEventStream
} from "./aws-event-stream.js";

/**
 * Byte-exact messages from AWS's own event-stream codec tests (awslabs/aws-c-event-stream,
 * tests/message_serializer_test.c; Apache-2.0, "AWS C Event Stream, Copyright Amazon.com, Inc. or
 * its affiliates"). Each payload is the 13 bytes `{'foo':'bar'}`.
 */
const FOO_BAR = [0x7b, 0x27, 0x66, 0x6f, 0x6f, 0x27, 0x3a, 0x27, 0x62, 0x61, 0x72, 0x27, 0x7d];
const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));
const PUBLISHED = {
  noOp: Uint8Array.from([0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x05, 0xc2, 0x48, 0xeb, 0x7d, 0x98, 0xc8, 0xff]),
  noHeaders: Uint8Array.from([
    0x00, 0x00, 0x00, 0x1d, 0x00, 0x00, 0x00, 0x00, 0xfd, 0x52, 0x8c, 0x5a, ...FOO_BAR, 0xc3, 0x65, 0x39, 0x36
  ]),
  stringHeader: Uint8Array.from([
    0x00, 0x00, 0x00, 0x3d, 0x00, 0x00, 0x00, 0x20, 0x07, 0xfd, 0x83, 0x96, 0x0c, ...ascii("content-type"), 0x07,
    0x00, 0x10, ...ascii("application/json"), ...FOO_BAR, 0x8d, 0x9c, 0x08, 0xb1
  ]),
  int32Header: Uint8Array.from([
    0x00, 0x00, 0x00, 0x2b, 0x00, 0x00, 0x00, 0x0e, 0x34, 0x8b, 0xec, 0x7b, 0x08, ...ascii("event-id"), 0x04,
    0x00, 0x00, 0xa0, 0x0c, ...FOO_BAR, 0xd3, 0x89, 0x02, 0x85
  ])
};

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
}

describe("AWS event stream framing", () => {
  it("computes the IEEE CRC-32", () => {
    expect(awsEventStreamCrc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(awsEventStreamCrc32(new Uint8Array(0))).toBe(0);
  });

  it("encodes the published messages byte for byte", () => {
    expect(encodeAwsEventStreamMessage({ headers: {}, payload: new Uint8Array(0) })).toEqual(PUBLISHED.noOp);
    expect(encodeAwsEventStreamMessage({ headers: {}, payload: "{'foo':'bar'}" })).toEqual(PUBLISHED.noHeaders);
    expect(encodeAwsEventStreamMessage({ headers: { "content-type": "application/json" }, payload: "{'foo':'bar'}" }))
      .toEqual(PUBLISHED.stringHeader);
    expect(encodeAwsEventStreamMessage({ headers: { "event-id": 0xa00c }, payload: "{'foo':'bar'}" }))
      .toEqual(PUBLISHED.int32Header);
  });

  it("decodes the published messages", () => {
    const decoder = new AwsEventStreamDecoder();
    const messages = decoder.push(
      Uint8Array.from([...PUBLISHED.noOp, ...PUBLISHED.noHeaders, ...PUBLISHED.stringHeader, ...PUBLISHED.int32Header])
    );
    decoder.end();
    expect(messages.map((message) => message.headers)).toEqual([
      {},
      {},
      { "content-type": "application/json" },
      { "event-id": 0xa00c }
    ]);
    expect(messages.map((message) => text(message.payload))).toEqual(["", "{'foo':'bar'}", "{'foo':'bar'}", "{'foo':'bar'}"]);
  });

  it("round-trips every header type", () => {
    const headers = {
      yes: true,
      no: false,
      count: -7,
      big: 9_007_199_254_740_993n,
      bytes: Uint8Array.of(1, 2, 3),
      at: new Date("2026-10-02T00:00:00.000Z"),
      ":event-type": "contentBlockDelta"
    };
    const [message] = new AwsEventStreamDecoder().push(encodeAwsEventStreamMessage({ headers, payload: "{}" }));
    expect(message!.headers).toEqual(headers);
  });

  it("reassembles messages split across chunks at every byte", async () => {
    const frames = Uint8Array.from([...PUBLISHED.stringHeader, ...PUBLISHED.int32Header]);
    const chunks = [...frames].map((byte) => Uint8Array.of(byte));
    const seen: string[] = [];
    for await (const message of readAwsEventStream(streamOf(...chunks))) seen.push(Object.keys(message.headers)[0]!);
    expect(seen).toEqual(["content-type", "event-id"]);
  });

  it("refuses a corrupted prelude, a corrupted message and a stream cut off mid-message", async () => {
    const badPrelude = PUBLISHED.noHeaders.slice();
    badPrelude[9] = badPrelude[9]! ^ 0xff;
    expect(() => new AwsEventStreamDecoder().push(badPrelude)).toThrow(/prelude checksum/);
    const badBody = PUBLISHED.noHeaders.slice();
    badBody[14] = badBody[14]! ^ 0xff;
    expect(() => new AwsEventStreamDecoder().push(badBody)).toThrow(/message checksum/);
    const corruptLength = PUBLISHED.noHeaders.slice(0, 12);
    corruptLength[2] = 0x7f;
    expect(() => new AwsEventStreamDecoder().push(corruptLength)).toThrow(/prelude checksum/);
    const prelude = new Uint8Array(12);
    prelude.set([0, 0, 0, 4, 0, 0, 0, 0]);
    new DataView(prelude.buffer).setUint32(8, awsEventStreamCrc32(prelude.subarray(0, 8)));
    expect(() => new AwsEventStreamDecoder().push(prelude)).toThrow(/out of range/);
    await expect(async () => {
      for await (const _ of readAwsEventStream(streamOf(PUBLISHED.noHeaders.subarray(0, 20)))) {
        // nothing completes
      }
    }).rejects.toThrow(/ended inside a message/);
  });

  it("stops reading when the signal aborts", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(PUBLISHED.noHeaders);
      }
    });
    const seen: number[] = [];
    await expect(async () => {
      for await (const message of readAwsEventStream(body, controller.signal)) {
        seen.push(message.payload.length);
        controller.abort(new Error("stop"));
      }
    }).rejects.toThrow(/stop/);
    expect(seen).toEqual([13]);
  });

  it("cancels the body when the reader stops before the end, and only then", async () => {
    // An endless body: each pull enqueues `frame`. `cancelled` records whether the reader let it go.
    const endless = (frame: Uint8Array): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          stream.enqueue(frame);
        },
        cancel() {
          cancelled = true;
        }
      });
      return { body, cancelled: () => cancelled };
    };

    const early = endless(PUBLISHED.noHeaders);
    for await (const _ of readAwsEventStream(early.body)) break;
    expect(early.cancelled()).toBe(true);

    const badPrelude = PUBLISHED.noHeaders.slice();
    badPrelude[9] = badPrelude[9]! ^ 0xff;
    const bad = endless(badPrelude);
    await expect(async () => {
      for await (const _ of readAwsEventStream(bad.body)) {
        // the first frame is refused
      }
    }).rejects.toThrow(/prelude checksum/);
    expect(bad.cancelled()).toBe(true);

    let finishedCancelled = false;
    const finished = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(PUBLISHED.noHeaders);
        stream.close();
      },
      cancel() {
        finishedCancelled = true;
      }
    });
    const payloads: number[] = [];
    for await (const message of readAwsEventStream(finished)) payloads.push(message.payload.length);
    expect(payloads).toEqual([13]);
    expect(finishedCancelled).toBe(false);
  });
});

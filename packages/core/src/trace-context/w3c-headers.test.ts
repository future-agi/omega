/**
 * The W3C headers against their test vectors (`w3c-vectors.fixture.ts`): every spec example, and every
 * traceparent and tracestate header case of the W3C test suite at its defaults (STRICT_LEVEL 2,
 * SPEC_LEVEL 1), parses to the outcome the suite asserts; the suite's header-name cases are the carrier's
 * tests below. What parses round-trips: written, then parsed again, it is the same.
 */

import { describe, expect, it } from "vitest";
import { decodeBaggageValue, encodeBaggageValue, formatBaggage, parseBaggage, BAGGAGE_MAX_BYTES, BAGGAGE_MAX_MEMBERS } from "./baggage.js";
import { extractTraceContext, injectTraceContext, omegaTraceparent } from "./carrier.js";
import { formatTraceparent, isTraceSampled, parseTraceparent } from "./traceparent.js";
import { formatTracestate, parseTracestate, setTracestateEntry } from "./tracestate.js";
import { BAGGAGE_VECTORS, TRACEPARENT_VECTORS, TRACESTATE_VECTORS } from "./w3c-vectors.fixture.js";
import { toOtlpWireId } from "../otel-egress.js";

describe("traceparent", () => {
  for (const vector of TRACEPARENT_VECTORS) {
    it(`${vector.source}: ${vector.name} -> ${vector.expect}`, () => {
      const parsed = parseTraceparent(vector.header);
      if (vector.expect === "restart") {
        expect(parsed).toBeUndefined();
        return;
      }
      expect(parsed).toBeDefined();
      const written = formatTraceparent(parsed!);
      const single = typeof vector.header === "string" ? vector.header : vector.header[0]!;
      expect(written).toBe(vector.written ?? single);
      // Round trip: what Omega writes parses back to the same ids and sampled bit.
      const again = parseTraceparent(written)!;
      expect([again.traceId, again.parentId, isTraceSampled(again)]).toEqual([parsed!.traceId, parsed!.parentId, isTraceSampled(parsed!)]);
    });
  }

  it("refuses to write an id that is not lowercase hex of its length, or all zeros", () => {
    expect(() => formatTraceparent({ traceId: "0".repeat(32), parentId: "1".repeat(16) })).toThrow(RangeError);
    expect(() => formatTraceparent({ traceId: "A".repeat(32), parentId: "1".repeat(16) })).toThrow(RangeError);
    expect(() => formatTraceparent({ traceId: "1".repeat(32), parentId: "1".repeat(15) })).toThrow(RangeError);
  });
});

describe("tracestate", () => {
  for (const vector of TRACESTATE_VECTORS) {
    it(`${vector.source}: ${vector.name}`, () => {
      const parsed = parseTracestate(vector.header);
      if (vector.expect === "discard") {
        expect(parsed).toBeUndefined();
        return;
      }
      expect(parsed?.map((entry) => [entry.key, entry.value])).toEqual(vector.expect);
      expect(parseTracestate(formatTracestate(parsed!))).toEqual(parsed);
    });
  }

  it("moves an updated vendor to the front, keeps the others in order, and stays within 32 members", () => {
    const entries = parseTracestate("rojo=00f067aa0ba902b7,congo=t61rcWkgMzE")!;
    expect(formatTracestate(setTracestateEntry(entries, "congo", "ucfJifl5GOE"))).toBe("congo=ucfJifl5GOE,rojo=00f067aa0ba902b7");
    const full = parseTracestate(Array.from({ length: 32 }, (_, index) => `k${index}=v`).join(","))!;
    const added = setTracestateEntry(full, "omega", "1");
    expect(added).toHaveLength(32);
    expect(added[0]).toEqual({ key: "omega", value: "1" });
    expect(added.at(-1)?.key).toBe("k30");
  });

  it("refuses to write a duplicate key or an invalid value", () => {
    expect(() => formatTracestate([{ key: "a", value: "1" }, { key: "a", value: "2" }])).toThrow(RangeError);
    expect(() => formatTracestate([{ key: "a", value: "x,y" }])).toThrow(RangeError);
  });
});

describe("baggage", () => {
  for (const vector of BAGGAGE_VECTORS) {
    it(`${vector.source}: ${vector.name}`, () => {
      const parsed = parseBaggage(vector.header);
      expect(parsed).toEqual(vector.expect);
      expect(parseBaggage(formatBaggage(parsed))).toEqual(parsed);
    });
  }

  it("percent-encodes what is outside the baggage octets, and % itself", () => {
    expect(encodeBaggageValue("DF 28")).toBe("DF%2028");
    expect(encodeBaggageValue("Amélie")).toBe("Am%C3%A9lie");
    expect(encodeBaggageValue("100%,\"a\";b\\")).toBe("100%25%2C%22a%22%3Bb%5C");
    expect(decodeBaggageValue(encodeBaggageValue("Amélie 100% ,;\\\""))).toBe("Amélie 100% ,;\\\"");
    expect(decodeBaggageValue("50%")).toBe("50%");
  });

  it("writes whole members only, within 64 members and 8192 bytes", () => {
    const many = Array.from({ length: 70 }, (_, index) => ({ key: `k${index}`, value: "v" }));
    expect(parseBaggage(formatBaggage(many))).toHaveLength(BAGGAGE_MAX_MEMBERS);
    const big = Array.from({ length: 3 }, (_, index) => ({ key: `k${index}`, value: "x".repeat(3_000) }));
    const written = formatBaggage(big);
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(BAGGAGE_MAX_BYTES);
    expect(parseBaggage(written).map((entry) => entry.value.length)).toEqual([3_000, 3_000]);
  });
});

describe("carrier", () => {
  const parent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

  it("reads the three headers by any letter case, from Node headers, plain objects and Fetch Headers", () => {
    for (const headers of [
      { traceparent: parent, tracestate: "rojo=1,congo=2", baggage: "userId=alice" },
      { TraceParent: parent, TRACESTATE: "rojo=1,congo=2", Baggage: "userId=alice" },
      new Headers({ traceparent: parent, tracestate: "rojo=1,congo=2", baggage: "userId=alice" })
    ]) {
      const context = extractTraceContext(headers);
      expect(context.traceparent?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      expect(context.tracestate.map((entry) => entry.key)).toEqual(["rojo", "congo"]);
      expect(context.baggage).toEqual([{ key: "userId", value: "alice" }]);
    }
  });

  it("discards tracestate without a valid traceparent, keeps baggage, and treats a repeated traceparent as invalid", () => {
    const noParent = extractTraceContext({ tracestate: "foo=1", baggage: "a=1" });
    expect(noParent.traceparent).toBeUndefined();
    expect(noParent.tracestate).toEqual([]);
    expect(noParent.baggage).toEqual([{ key: "a", value: "1" }]);
    // Node joins a repeated header with ", "; Fetch Headers does too.
    expect(extractTraceContext({ traceparent: `${parent}, ${parent}` }).traceparent).toBeUndefined();
    expect(extractTraceContext({ traceparent: [parent, parent] }).traceparent).toBeUndefined();
    expect(extractTraceContext({ traceparent: parent, TraceParent: parent }).traceparent).toBeUndefined();
  });

  it("ignores headers under other names (the suite's trace-parent, trace.parent, trace-state, trace.state)", () => {
    const context = extractTraceContext({ "trace-parent": parent, "trace.parent": parent, "trace-state": "foo=1", "trace.state": "foo=1" });
    expect(context.traceparent).toBeUndefined();
    expect(extractTraceContext({ traceparent: parent, "trace-state": "foo=1", "trace.state": "foo=1" }).tracestate).toEqual([]);
  });

  it("writes lowercase headers and leaves out an empty tracestate or baggage", () => {
    expect(injectTraceContext({}, { traceparent: parent, tracestate: [], baggage: [] })).toEqual({ traceparent: parent });
    expect(injectTraceContext({ accept: "*/*" }, {
      traceparent: parent, tracestate: [{ key: "omega", value: "r1" }], baggage: [{ key: "deployment", value: "dep 1" }]
    })).toEqual({ accept: "*/*", traceparent: parent, tracestate: "omega=r1", baggage: "deployment=dep%201" });
  });

  it("writes an Omega span's traceparent with the ids the exporters send for it", () => {
    const header = omegaTraceparent("trace_abc", "span_0011aabb");
    const parsed = parseTraceparent(header)!;
    expect(parsed.traceId).toBe(toOtlpWireId("trace_abc", 32));
    expect(parsed.parentId).toBe(toOtlpWireId("span_0011aabb", 16));
    expect(isTraceSampled(parsed)).toBe(true);
    expect(isTraceSampled(parseTraceparent(omegaTraceparent("trace_abc", "span_0011aabb", false))!)).toBe(false);
  });
});

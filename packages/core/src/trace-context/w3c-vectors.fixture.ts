/**
 * Test vectors for the W3C headers, each labelled with where it comes from.
 *
 *   - `spec`: an example printed in the W3C Trace Context Recommendation (2021-11-23) or the Baggage
 *     Candidate Recommendation (2024-05-30).
 *   - `harness`: a case of the W3C trace-context test suite (github.com/w3c/trace-context, test/test.py,
 *     main), with the outcome it asserts at its defaults (STRICT_LEVEL 2, SPEC_LEVEL 1): `keep` (the trace
 *     id is propagated) or `restart` (the header is ignored); for tracestate, the members kept or `discard`.
 *     Where the suite accepts either outcome (a duplicated key keeps either value), the vector pins
 *     Omega's choice.
 *   - `abnf`: a case the suite does not send, read straight off the grammar.
 *
 * The grammars are the ones the suite checks at those defaults: traceparent is the Level 1
 * Recommendation (2021-11-23); tracestate's key rule is Level 2 (Candidate Recommendation Draft,
 * 2024-03-28), where `@` may appear anywhere after a key's first character. The suite's SPEC_LEVEL 2 case
 * (propagating the `random` flag) is not covered: Omega writes only the sampled flag.
 */

const TRACE = "12345678901234567890123456789012";
const PARENT = "1234567890123456";

export interface TraceparentVector {
  readonly source: "spec" | "harness" | "abnf";
  readonly name: string;
  readonly header: string | readonly string[];
  readonly expect: "keep" | "restart";
  /** For `keep`: the header Omega writes back (version 00). */
  readonly written?: string;
}

export const TRACEPARENT_VECTORS: readonly TraceparentVector[] = [
  { source: "spec", name: "sampled", header: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", expect: "keep" },
  { source: "spec", name: "not sampled", header: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00", expect: "keep" },
  { source: "spec", name: "example a", header: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", expect: "keep" },
  { source: "spec", name: "example b", header: "00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01", expect: "keep" },
  { source: "spec", name: "example c", header: "00-0af7651916cd43dd8448eb211c80319c-b9c7c989f97918e1-01", expect: "keep" },
  { source: "harness", name: "traceparent_included_tracestate_missing", header: `00-${TRACE}-${PARENT}-01`, expect: "keep" },
  { source: "harness", name: "traceparent_duplicated", header: [`00-${TRACE.slice(0, 31)}1-${PARENT}-01`, `00-${TRACE}-${PARENT}-01`], expect: "restart" },
  { source: "harness", name: "version_0x00 trailing dot", header: `00-${TRACE}-${PARENT}-01.`, expect: "restart" },
  { source: "harness", name: "version_0x00 future fields", header: `00-${TRACE}-${PARENT}-01-what-the-future-will-be-like`, expect: "restart" },
  { source: "harness", name: "version_0xcc", header: `cc-${TRACE}-${PARENT}-01`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "version_0xcc future fields", header: `cc-${TRACE}-${PARENT}-01-what-the-future-will-be-like`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "version_0xcc bad separator", header: `cc-${TRACE}-${PARENT}-01.what-the-future-will-be-like`, expect: "restart" },
  { source: "harness", name: "version_0xff", header: `ff-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "version_illegal_characters 1", header: `.0-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "version_illegal_characters 2", header: `0.-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "version_too_long 3", header: `000-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "version_too_long 4", header: `0000-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "version_too_short", header: `0-${TRACE}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "trace_id_all_zero", header: `00-${"0".repeat(32)}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "trace_id_illegal_characters 1", header: `00-.${TRACE.slice(1)}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "trace_id_illegal_characters 2", header: `00-${TRACE.slice(0, 31)}.-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "trace_id_too_long", header: `00-${TRACE}3-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "trace_id_too_short", header: `00-${TRACE.slice(0, 31)}-${PARENT}-01`, expect: "restart" },
  { source: "harness", name: "parent_id_all_zero", header: `00-${TRACE}-${"0".repeat(16)}-01`, expect: "restart" },
  { source: "harness", name: "parent_id_illegal_characters 1", header: `00-${TRACE}-.${PARENT.slice(1)}-01`, expect: "restart" },
  { source: "harness", name: "parent_id_illegal_characters 2", header: `00-${TRACE}-${PARENT.slice(0, 15)}.-01`, expect: "restart" },
  { source: "harness", name: "parent_id_too_long", header: `00-${TRACE}-${PARENT}7-01`, expect: "restart" },
  { source: "harness", name: "parent_id_too_short", header: `00-${TRACE}-${PARENT.slice(0, 15)}-01`, expect: "restart" },
  { source: "harness", name: "trace_flags_illegal_characters 1", header: `00-${TRACE}-${PARENT}-.0`, expect: "restart" },
  { source: "harness", name: "trace_flags_illegal_characters 2", header: `00-${TRACE}-${PARENT}-0.`, expect: "restart" },
  { source: "harness", name: "trace_flags_too_long", header: `00-${TRACE}-${PARENT}-001`, expect: "restart" },
  { source: "harness", name: "trace_flags_too_short", header: `00-${TRACE}-${PARENT}-1`, expect: "restart" },
  { source: "harness", name: "traceparent_ows_handling leading space", header: ` 00-${TRACE}-${PARENT}-01`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "traceparent_ows_handling leading tab", header: `\t00-${TRACE}-${PARENT}-01`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "traceparent_ows_handling trailing space", header: `00-${TRACE}-${PARENT}-01 `, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "traceparent_ows_handling trailing tab", header: `00-${TRACE}-${PARENT}-01\t`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "harness", name: "traceparent_ows_handling both", header: `\t 00-${TRACE}-${PARENT}-01 \t`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` },
  { source: "abnf", name: "uppercase hex trace id", header: "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01", expect: "restart" },
  { source: "abnf", name: "unknown flags written as zero", header: `00-${TRACE}-${PARENT}-ff`, expect: "keep", written: `00-${TRACE}-${PARENT}-01` }
];

export interface TracestateVector {
  readonly source: "spec" | "harness" | "abnf";
  readonly name: string;
  readonly header: string | readonly string[];
  /** The members kept, leftmost first, or `"discard"` for a header dropped whole. */
  readonly expect: readonly (readonly [string, string])[] | "discard";
}

const allowedValue = (() => {
  let text = "";
  for (let code = 0x20; code <= 0x7e; code += 1) if (code !== 0x2c && code !== 0x3d) text += String.fromCharCode(code);
  return text;
})();
const members = (from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, index) => {
    const n = String(from + index).padStart(2, "0");
    return `bar${n}=${n}`;
  }).join(",");

export const TRACESTATE_VECTORS: readonly TracestateVector[] = [
  { source: "spec", name: "one vendor", header: "congo=t61rcWkgMzE", expect: [["congo", "t61rcWkgMzE"]] },
  { source: "spec", name: "two vendors", header: "rojo=00f067aa0ba902b7,congo=t61rcWkgMzE", expect: [["rojo", "00f067aa0ba902b7"], ["congo", "t61rcWkgMzE"]] },
  { source: "spec", name: "opaque values", header: "vendorname1=opaqueValue1,vendorname2=opaqueValue2", expect: [["vendorname1", "opaqueValue1"], ["vendorname2", "opaqueValue2"]] },
  { source: "harness", name: "tracestate_included_traceparent_included", header: "foo=1,bar=2", expect: [["foo", "1"], ["bar", "2"]] },
  { source: "harness", name: "tracestate_empty_header", header: "", expect: [] },
  { source: "harness", name: "tracestate_empty_header then value", header: ["", "foo=1"], expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_empty_header value then empty", header: ["foo=1", ""], expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_multiple_headers_different_keys", header: ["foo=1,bar=2", "rojo=1,congo=2", "baz=3"], expect: [["foo", "1"], ["bar", "2"], ["rojo", "1"], ["congo", "2"], ["baz", "3"]] },
  { source: "harness", name: "tracestate_duplicated_keys", header: "foo=1,foo=2", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_duplicated_keys same value", header: "foo=1,foo=1", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_duplicated_keys two headers", header: ["foo=1", "foo=2"], expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_all_allowed_characters", header: [`abcdefghijklmnopqrstuvwxyz0123456789_-*/=${allowedValue}`, `abcdefghijklmnopqrstuvwxyz0123456789_-*/@a-z0-9_-*/=${allowedValue}`], expect: [["abcdefghijklmnopqrstuvwxyz0123456789_-*/", allowedValue], ["abcdefghijklmnopqrstuvwxyz0123456789_-*/@a-z0-9_-*/", allowedValue]] },
  { source: "harness", name: "tracestate_ows_handling mixed", header: "foo=1 \t , \t bar=2, \t baz=3", expect: [["foo", "1"], ["bar", "2"], ["baz", "3"]] },
  { source: "harness", name: "tracestate_ows_handling tabs", header: "foo=1\t \t,\t \tbar=2,\t \tbaz=3", expect: [["foo", "1"], ["bar", "2"], ["baz", "3"]] },
  { source: "harness", name: "tracestate_ows_handling around", header: "\t foo=1 \t", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_ows_handling leading space", header: " foo=1", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_ows_handling leading tab", header: "\tfoo=1", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_ows_handling trailing space", header: "foo=1 ", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_ows_handling trailing tab", header: "foo=1\t", expect: [["foo", "1"]] },
  { source: "harness", name: "tracestate_key_illegal_characters space", header: "foo =1", expect: "discard" },
  { source: "harness", name: "tracestate_key_illegal_characters upper", header: "FOO=1", expect: "discard" },
  { source: "harness", name: "tracestate_key_illegal_characters dot", header: "foo.bar=1", expect: "discard" },
  { source: "harness", name: "tracestate_key_illegal_vendor_format trailing @", header: "foo@=1,bar=2", expect: [["foo@", "1"], ["bar", "2"]] },
  { source: "harness", name: "tracestate_key_illegal_vendor_format leading @", header: "@foo=1,bar=2", expect: "discard" },
  { source: "harness", name: "tracestate_key_illegal_vendor_format two @ together", header: "foo@@bar=1,bar=2", expect: [["foo@@bar", "1"], ["bar", "2"]] },
  { source: "harness", name: "tracestate_key_illegal_vendor_format two @ apart", header: "foo@bar@baz=1,bar=2", expect: [["foo@bar@baz", "1"], ["bar", "2"]] },
  { source: "abnf", name: "key starting with a digit", header: "0vendor=1,1t@v=2", expect: [["0vendor", "1"], ["1t@v", "2"]] },
  { source: "abnf", name: "key starting with a character other than a letter or digit", header: "_foo=1", expect: "discard" },
  { source: "harness", name: "tracestate_member_count_limit 32", header: [members(1, 10), members(11, 20), members(21, 30), members(31, 32)], expect: Array.from({ length: 32 }, (_, index) => [`bar${String(index + 1).padStart(2, "0")}`, String(index + 1).padStart(2, "0")] as const) },
  { source: "harness", name: "tracestate_member_count_limit 33", header: [members(1, 10), members(11, 20), members(21, 30), members(31, 33)], expect: "discard" },
  { source: "harness", name: "tracestate_key_length_limit 256", header: ["foo=1", `${"z".repeat(256)}=1`], expect: [["foo", "1"], ["z".repeat(256), "1"]] },
  { source: "harness", name: "tracestate_key_length_limit 257", header: ["foo=1", `${"z".repeat(257)}=1`], expect: "discard" },
  { source: "harness", name: "tracestate_key_length_limit tenant 241 system 14", header: ["foo=1", `${"t".repeat(241)}@${"v".repeat(14)}=1`], expect: [["foo", "1"], [`${"t".repeat(241)}@${"v".repeat(14)}`, "1"]] },
  { source: "harness", name: "tracestate_key_length_limit tenant 242", header: ["foo=1", `${"t".repeat(242)}@v=1`], expect: [["foo", "1"], [`${"t".repeat(242)}@v`, "1"]] },
  { source: "harness", name: "tracestate_key_length_limit system 15", header: ["foo=1", `t@${"v".repeat(15)}=1`], expect: [["foo", "1"], [`t@${"v".repeat(15)}`, "1"]] },
  { source: "abnf", name: "key with @ of 257 characters", header: ["foo=1", `${"t".repeat(241)}@${"v".repeat(15)}=1`], expect: "discard" },
  { source: "harness", name: "tracestate_value_illegal_characters equals", header: "foo=bar=baz", expect: "discard" },
  { source: "harness", name: "tracestate_value_illegal_characters empty", header: "foo=,bar=3", expect: "discard" }
];

export interface BaggageVector {
  readonly source: "spec" | "abnf";
  readonly name: string;
  readonly header: string | readonly string[];
  readonly expect: readonly { key: string; value: string; properties?: readonly { key: string; value?: string }[] }[];
}

export const BAGGAGE_VECTORS: readonly BaggageVector[] = [
  {
    source: "spec", name: "properties", header: "key1=value1;property1;property2, key2 = value2, key3=value3; propertyKey=propertyValue",
    expect: [
      { key: "key1", value: "value1", properties: [{ key: "property1" }, { key: "property2" }] },
      { key: "key2", value: "value2" },
      { key: "key3", value: "value3", properties: [{ key: "propertyKey", value: "propertyValue" }] }
    ]
  },
  { source: "spec", name: "encoded space", header: "userId=alice,serverNode=DF%2028,isProduction=false", expect: [{ key: "userId", value: "alice" }, { key: "serverNode", value: "DF 28" }, { key: "isProduction", value: "false" }] },
  { source: "spec", name: "encoded UTF-8", header: "userId=Am%C3%A9lie,serverNode=DF%2028,isProduction=false", expect: [{ key: "userId", value: "Amélie" }, { key: "serverNode", value: "DF 28" }, { key: "isProduction", value: "false" }] },
  { source: "spec", name: "two headers", header: ["userId=alice", "serverNode=DF%2028,isProduction=false"], expect: [{ key: "userId", value: "alice" }, { key: "serverNode", value: "DF 28" }, { key: "isProduction", value: "false" }] },
  { source: "spec", name: "spaces around", header: ["userId =   alice", "serverNode = DF%2028, isProduction = false"], expect: [{ key: "userId", value: "alice" }, { key: "serverNode", value: "DF 28" }, { key: "isProduction", value: "false" }] },
  { source: "abnf", name: "invalid member dropped, rest kept", header: "good=1,bad key=2,also=\"quoted\",fine=3", expect: [{ key: "good", value: "1" }, { key: "fine", value: "3" }] },
  { source: "abnf", name: "equals inside a value", header: "expr=a=b", expect: [{ key: "expr", value: "a=b" }] },
  { source: "abnf", name: "invalid UTF-8 escape", header: "bad=%C3%28", expect: [{ key: "bad", value: "�(" }] }
];

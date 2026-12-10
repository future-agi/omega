// Run webhooks on the run request (`webhook` and `webhookContext`), and on a rerun. The rules copy the run notice's
// own: a request the runtime accepts never yields a notice the run events route refuses. Every refusal is 400
// `invalid_run` with the field, and never repeats the value it refused.
import { describe, expect, it } from "vitest";
import {
  parseStudioEntryRunRequest, parseStudioRerunRequest, parseStudioRunWebhook, isStudioWebhookEndpointId, StudioProtocolError,
  STUDIO_WEBHOOK_CONTEXT_MAX_BYTES, STUDIO_WEBHOOK_CONTEXT_MAX_KEYS, STUDIO_WEBHOOK_MAX_CHARS
} from "./index.js";

const ENDPOINT = "whep_01M5FFQV9R5CY4TQKFE20S58XM";
const URL_FORM = "https://hooks.example.com/omega?job=1";

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) {
    if (error instanceof StudioProtocolError) return error;
    throw error;
  }
  throw new Error("expected the request to be refused");
}

const run = (extra: Record<string, unknown>) => parseStudioEntryRunRequest({ input: "hi", ...extra });

describe("webhook on a run request", () => {
  it("accepts an endpoint id, an https address, null, and no webhook at all", () => {
    expect(run({ webhook: ENDPOINT }).webhook).toBe(ENDPOINT);
    expect(run({ webhook: URL_FORM, webhookContext: { ticket: "T-1042", priority: 2 } })).toMatchObject({
      webhook: URL_FORM, webhookContext: { ticket: "T-1042", priority: 2 }
    });
    expect(run({ webhook: null, webhookContext: null }).webhook).toBeNull();
    expect(run({})).not.toHaveProperty("webhook");
    expect(parseStudioRunWebhook({ input: "hi" })).toBeUndefined();
    expect(parseStudioRunWebhook({ webhook: null, webhookContext: null })).toBeUndefined();
    expect(parseStudioRunWebhook({ webhook: ENDPOINT })).toEqual({ webhook: ENDPOINT, webhookContext: null });
    expect(parseStudioRunWebhook({ webhookContext: { team: "a" } })).toEqual({ webhook: null, webhookContext: { team: "a" } });
  });

  it("tells an endpoint id from an address", () => {
    expect(isStudioWebhookEndpointId(ENDPOINT)).toBe(true);
    expect(isStudioWebhookEndpointId(URL_FORM)).toBe(false);
    expect(isStudioWebhookEndpointId("whep_01m5ffqv9r5cy4tqkfe20s58xm")).toBe(false);
    expect(isStudioWebhookEndpointId(`${ENDPOINT}X`)).toBe(false);
  });

  it("refuses an empty webhook with its own sentence", () => {
    const error = refusal(() => run({ webhook: "" }));
    expect({ code: error.code, status: error.status, field: error.details?.field }).toEqual({ code: "invalid_run", status: 400, field: "webhook" });
    expect(error.message).toBe("webhook must not be empty.");
  });

  it("refuses every webhook the run notice could not carry, naming the field and never the value", () => {
    const refused: unknown[] = [
      42, true, {}, ["https://hooks.example.com"],
      "http://hooks.example.com/omega",
      "hooks.example.com/omega",
      "https://",
      `https://hooks.example.com/${"a".repeat(STUDIO_WEBHOOK_MAX_CHARS)}`,
      "https://hooks.example.com/with space",
      "https://hooks.example.com/tab\there",
      "https://user:secret-password@hooks.example.com/omega",
      "https://hooks.example.com/omega#fragment",
      "whep_01M5FFQV9R5CY4TQKFE20S58X",
      "whep_01M5FFQV9R5CY4TQKFE20S58XMM",
      "whep_01M5FFQV9R5CY4TQKFE20S58XU",
      "whep_01m5ffqv9r5cy4tqkfe20s58xm"
    ];
    for (const webhook of refused) {
      const error = refusal(() => run({ webhook }));
      expect(error.code, JSON.stringify(webhook)).toBe("invalid_run");
      expect(error.status).toBe(400);
      expect(error.details?.field).toBe("webhook");
      expect(error.message).toBe(
        "webhook must be an https URL of at most 2048 characters, without credentials, spaces or a fragment, or a webhook endpoint id (whep_...)."
      );
      if (typeof webhook === "string" && webhook.length > 8) expect(JSON.stringify(error.toJSON())).not.toContain(webhook.slice(8));
    }
  });

  it("accepts an address of exactly the longest length", () => {
    const prefix = "https://hooks.example.com/";
    const longest = prefix + "a".repeat(STUDIO_WEBHOOK_MAX_CHARS - prefix.length);
    expect(longest.length).toBe(STUDIO_WEBHOOK_MAX_CHARS);
    expect(run({ webhook: longest }).webhook).toBe(longest);
  });
});

describe("webhookContext on a run request", () => {
  const contextSentence = "webhookContext must be an object of at most 16 keys and 1024 bytes; each value is text of at most 256 characters, a number, true, false or null.";
  const refusedContext = (webhookContext: unknown) => {
    const error = refusal(() => parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext }));
    expect(error.code).toBe("invalid_run");
    expect(error.status).toBe(400);
    expect(error.details?.field).toBe("webhookContext");
    expect(error.message).toBe(contextSentence);
    return error;
  };

  it("accepts every value type the notice carries", () => {
    const context = { text: "t", number: 1.5, negative: -3, yes: true, no: false, nothing: null, "dotted.key-name_1": "ok" };
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: context })).toEqual({ webhook: ENDPOINT, webhookContext: context });
  });

  it("refuses a context that is not a flat object of the allowed values", () => {
    for (const value of ["text", 1, true, [], [{ a: 1 }], { nested: { a: 1 } }, { list: [1] }, { bad: Number.POSITIVE_INFINITY }, { bad: Number.NaN }]) {
      refusedContext(value);
    }
  });

  it("refuses more than 16 keys and a key outside the key pattern", () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, index) => [`k${index}`, index]));
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: keys(STUDIO_WEBHOOK_CONTEXT_MAX_KEYS) })?.webhookContext).toEqual(keys(16));
    refusedContext(keys(STUDIO_WEBHOOK_CONTEXT_MAX_KEYS + 1));
    for (const key of ["", "has space", "slash/key", "a".repeat(65), "é"]) refusedContext({ [key]: 1 });
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: { ["a".repeat(64)]: 1 } })).toBeDefined();
  });

  it("measures text values in characters: 256 is accepted, 257 refused, an emoji counts once", () => {
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: { t: "a".repeat(256) } })).toBeDefined();
    refusedContext({ t: "a".repeat(257) });
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: { t: "\u{1F600}".repeat(200) } })).toBeDefined();
  });

  it("refuses a lone surrogate in a key or a value", () => {
    refusedContext({ t: "a\ud800b" });
    refusedContext({ t: "\udc00" });
    refusedContext({ ["k\ud800"]: 1 });
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: { t: "😀" } })).toBeDefined();
  });

  it("measures the 1024-byte cap as UTF-8 of JSON.stringify: 1024 accepted, 1025 refused, ASCII, non-ASCII and floats", () => {
    // {"a":"<n chars>"} is 8 bytes plus the text; five keys keep each text within 256 characters.
    const ascii = (total: number) => {
      const context: Record<string, string> = {};
      let left = total - 2; // the braces
      for (let index = 0; left > 0; index++) {
        const key = `k${index}`;
        const overhead = key.length + 5 + (index === 0 ? 0 : 1); // "k":"" plus a comma
        const size = Math.min(256, left - overhead);
        context[key] = "a".repeat(size);
        left -= overhead + size;
      }
      return context;
    };
    const exact = ascii(STUDIO_WEBHOOK_CONTEXT_MAX_BYTES);
    expect(new TextEncoder().encode(JSON.stringify(exact)).length).toBe(1024);
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: exact })).toBeDefined();
    const over = ascii(STUDIO_WEBHOOK_CONTEXT_MAX_BYTES + 1);
    expect(new TextEncoder().encode(JSON.stringify(over)).length).toBe(1025);
    refusedContext(over);
    // 'é' is two bytes in UTF-8 and one character: measured in characters these would both pass.
    const base = ascii(STUDIO_WEBHOOK_CONTEXT_MAX_BYTES - 1);
    const firstKey = Object.keys(base)[0]!;
    expect(base[firstKey]).toBe("a".repeat(256));
    const accented = { ...base, [firstKey]: `${"a".repeat(255)}é` };
    expect(new TextEncoder().encode(JSON.stringify(accented)).length).toBe(1024);
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: accented })).toBeDefined();
    const overAccented = { ...base, [firstKey]: `${"a".repeat(254)}éé` };
    expect(new TextEncoder().encode(JSON.stringify(overAccented)).length).toBe(1025);
    refusedContext(overAccented);
    // A float is measured as JSON.stringify writes it (1.5e-7, not 1.5e-07).
    const withFloat = { ...ascii(STUDIO_WEBHOOK_CONTEXT_MAX_BYTES - ",\"f\":1.5e-7".length), f: 1.5e-7 };
    expect(new TextEncoder().encode(JSON.stringify(withFloat)).length).toBe(1024);
    expect(parseStudioRunWebhook({ webhook: ENDPOINT, webhookContext: withFloat })).toBeDefined();
    refusedContext({ ...withFloat, f: 1.25e-7 });
  });

  it("never repeats a refused value", () => {
    const error = refusedContext({ secretish: "value-that-must-not-be-echoed", ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, i])) });
    expect(JSON.stringify(error.toJSON())).not.toContain("value-that-must-not-be-echoed");
  });
});

describe("webhook on a rerun", () => {
  it("accepts webhook null (send none) beside the policy keys", () => {
    expect(parseStudioRerunRequest({ webhook: null, durability: "exit" })).toEqual({ webhook: null, durability: "exit" });
    expect(parseStudioRerunRequest({ durability: "exit" })).toEqual({ durability: "exit" });
    expect(parseStudioRerunRequest(undefined)).toEqual({});
  });

  it("refuses any other webhook value: a rerun keeps the run's own", () => {
    for (const webhook of [ENDPOINT, URL_FORM, "", 1]) {
      const error = refusal(() => parseStudioRerunRequest({ webhook }));
      expect(error.code).toBe("invalid_run");
      expect(error.details?.field).toBe("webhook");
      expect(error.message).toBe("a rerun keeps the original run's webhook; set webhook to null to send none.");
    }
    const context = refusal(() => parseStudioRerunRequest({ webhookContext: { a: 1 } }));
    expect(context.details?.field).toBe("webhookContext");
  });
});

import { describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import type { JsonValue } from "./types.js";

// One canonical masked form for a JSON document that is re-read and re-written.
// Every string value and every member name is masked; masking a masked document changes nothing, even when a held value
// overlaps the placeholder; members that mask alike are all kept. Values are synthetic.

type Canonical = (value: JsonValue, options?: { readonly values?: readonly string[] }) => JsonValue;
/** Read through a dynamic import, so this file runs where the helper does not exist yet (the red commit). */
async function canonical(): Promise<Canonical> {
  const module = (await import("./json-canonical-redaction.js").catch(() => ({}))) as { readonly canonicalRedactedJson?: Canonical };
  expect(typeof module.canonicalRedactedJson, "core exports canonicalRedactedJson").toBe("function");
  return module.canonicalRedactedJson!;
}

const HELD = "heldValueProbe0123456789";

describe("canonicalRedactedJson", () => {
  it("masks held values in string values and in member names, keeping every member", async () => {
    const mask = await canonical();
    const out = mask({ [`k-${HELD}`]: `v-${HELD}`, list: [`a ${HELD}`, 3, null, true] }, { values: [HELD] });
    const text = JSON.stringify(out);
    expect(text.includes(HELD), "no held value remains").toBe(false);
    expect(text.includes(`"k-${REDACTED_PLACEHOLDER}":"v-${REDACTED_PLACEHOLDER}"`), "the member name and its value are masked").toBe(true);
    expect(JSON.stringify((out as { list: JsonValue[] }).list) === JSON.stringify([`a ${REDACTED_PLACEHOLDER}`, 3, null, true]), "the array keeps its order and types").toBe(true);
  });

  it("two member names that mask alike are both kept, the later one numbered", async () => {
    const mask = await canonical();
    const other = "otherHeldValue0123";
    const out = mask({ [HELD]: 1, [other]: 2 }, { values: [HELD, other] });
    expect(JSON.stringify(Object.keys(out as object)) === JSON.stringify([REDACTED_PLACEHOLDER, `${REDACTED_PLACEHOLDER}#2`]), "both members are kept, the later numbered").toBe(true);
    expect(JSON.stringify(Object.values(out as object)) === "[1,2]", "their values are kept in order").toBe(true);
  });

  it("masking a masked document changes nothing, even for a held value inside the placeholder", async () => {
    const mask = await canonical();
    const values = ["redacted", HELD];
    const once = mask({ goal: "revoke redacted", steps: [`use ${HELD}`, "redacted twice: redacted"] }, { values });
    const twice = mask(once, { values });
    expect(JSON.stringify(twice) === JSON.stringify(once), "masking again changes nothing").toBe(true);
    expect(JSON.stringify(once).includes("[[redacted]]"), "the placeholder never grows").toBe(false);
    expect((once as { goal: string }).goal === `revoke ${REDACTED_PLACEHOLDER}`, "the held value inside ordinary text is masked once").toBe(true);
  });

  it("a held value that contains the placeholder is masked too, and stays settled", async () => {
    const mask = await canonical();
    const held = `pre${REDACTED_PLACEHOLDER}post`;
    const once = mask(`x ${held} y`, { values: [held] });
    expect(once === `x ${REDACTED_PLACEHOLDER} y`, "a held value containing the placeholder is masked").toBe(true);
    expect(mask(once, { values: [held] }) === once, "and stays settled").toBe(true);
  });

  it("a member named __proto__ stays an ordinary member and pollutes nothing", async () => {
    const mask = await canonical();
    const input = JSON.parse(`{"__proto__":{"polluted":true},"ok":1}`) as JsonValue;
    const out = mask(input, { values: [HELD] }) as Record<string, unknown>;
    expect(JSON.stringify(Object.keys(out)) === JSON.stringify(["__proto__", "ok"]), "__proto__ stays an own member").toBe(true);
    expect(({} as { polluted?: unknown }).polluted, "Object.prototype is unchanged").toBeUndefined();
  });

  it("control: without held values only the shape rules apply and ordinary text is unchanged", async () => {
    const mask = await canonical();
    expect(mask({ a: "plain words", b: [1, "two"] })).toEqual({ a: "plain words", b: [1, "two"] });
  });
});


describe("r4 canonical member allocation", () => {
  it("skips a numbered name that completes a held value, keeping all members and stable names", async () => {
    const mask = await canonical();
    const other = "OtherHeldCollisionProbe0123";
    const heldSuffix = "suffixAb#2";
    const values = [HELD, other, heldSuffix];
    const once = mask({ [`k-${HELD}-suffixAb`]: 1, [`k-${other}-suffixAb`]: 2 }, { values });
    const text = JSON.stringify(once);
    expect(values.every((value) => !text.includes(value)), "generated names contain no held value").toBe(true);
    expect(Object.keys(once as object).length === 2, "colliding members are retained").toBe(true);
    expect(JSON.stringify(mask(once, { values })) === text, "generated names are canonical on a second pass").toBe(true);
  });

  it("literal replacement ignores post-import String Symbol.split hooks", async () => {
    const mask = await canonical();
    const before = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
    let refused = false;
    let safe = false;
    try {
      Object.defineProperty(String.prototype, Symbol.split, { configurable: true, value: (text: string) => [text] });
      try { safe = !JSON.stringify(mask({ value: HELD, [HELD]: HELD }, { values: [HELD] })).includes(HELD); }
      catch { refused = true; }
    } finally {
      if (before === undefined) Reflect.deleteProperty(String.prototype, Symbol.split);
      else Object.defineProperty(String.prototype, Symbol.split, before);
    }
    expect(refused || safe, "a polluted separator hook cannot bypass held-value masking").toBe(true);
  });
});


it("a generated suffix cannot complete a held value across the placeholder boundary", async () => {
  const mask = await canonical();
  const other = "OtherHeldMarkerProbe0123";
  const suffixHeld = "edacted]#2";
  const values = [HELD, other, suffixHeld];
  const once = mask({ [HELD]: 1, [other]: 2 }, { values });
  expect(!JSON.stringify(once).includes(suffixHeld), "generated suffixes are checked over their entire spelling").toBe(true);
  expect(JSON.stringify(mask(once, { values })) === JSON.stringify(once), "the safe collision spelling is stable").toBe(true);
});


// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { redactSecretsInText } from "./secret-redaction.js";

it("the transitive free-text helper also avoids separator protocol dispatch", () => {
  const before = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
  let safe = false;
  try {
    Object.defineProperty(String.prototype, Symbol.split, { configurable: true, value: (text: string) => [text] });
    safe = !redactSecretsInText(`prefix ${HELD} suffix`, { values: [HELD] }).includes(HELD);
  } finally {
    if (before === undefined) Reflect.deleteProperty(String.prototype, Symbol.split);
    else Object.defineProperty(String.prototype, Symbol.split, before);
  }
  expect(safe, "the free-text exact-value branch does not call the separator hook").toBe(true);
});


it("incomplete and partial PEM blocks have a delimiter-free canonical projection", async () => {
  const mask = await canonical();
  const body = "PartialPemBodyAbCdEf0123456789XYZ";
  const excerpt = body.slice(4, 20);
  const blocks = [
    `-----BEGIN PRIVATE KEY-----\n${body}`,
    `-----BEGIN RSA PRIVATE KEY-----\r\n${body}\r\n-----END RSA PRIVATE`,
    `-----BEGIN EC PRIVATE KEY-----\\n${body}\\n-----END`,
    "-----BEGIN PRIVATE KEY-----",
    `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\n${body}`,
  ];
  for (const block of blocks) {
    const input = { block, [block]: "ordinary" };
    const once = mask(input, { values: [] });
    const text = JSON.stringify(once);
    expect(!text.includes(body) && !text.includes("-----BEGIN"), "neither an incomplete body nor a surviving opening delimiter is emitted").toBe(true);
    expect(JSON.stringify(mask(once, { values: [] })) === text, "incomplete and partial PEM projections are unchanged on reread").toBe(true);
  }
  const once = mask([blocks[0]!, { [excerpt]: excerpt }], { values: [] });
  const text = JSON.stringify(once);
  expect(!text.includes(excerpt), "an incomplete block also masks sibling values and member names").toBe(true);
  expect(JSON.stringify(mask(once, { values: [] })) === text, "the cross-field incomplete projection is canonical").toBe(true);
});

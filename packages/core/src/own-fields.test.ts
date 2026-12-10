import { afterEach, describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { holdsField, ownCopy, ownField, ownJsonCopy, regExpExec, regExpMatch, regExpReplace, regExpTest, setOwn } from "./own-fields.js";

const polluted: string[] = [];
function pollute(key: string, value: unknown, enumerable = false): void {
  polluted.push(key);
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable });
}
afterEach(() => {
  for (const key of polluted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});

describe("ownField: a property the object holds itself, never one its prototype chain holds", () => {
  it("reads an own property, own undefined and null included, and gives undefined for an absent one", () => {
    const options: { orgId?: string | undefined; ownerId?: string | null } = { orgId: "acme", ownerId: null };
    expect(ownField(options, "orgId")).toBe("acme");
    expect(ownField(options, "ownerId")).toBeNull();
    expect(ownField({ orgId: undefined } as { orgId?: string | undefined }, "orgId")).toBeUndefined();
    expect(ownField({} as { orgId?: string }, "orgId")).toBeUndefined();
  });
  it("is undefined for a field only Object.prototype holds, enumerable (a JSON __proto__ merge) or not, and an own one still wins", () => {
    pollute("orgId", "attacker");
    pollute("allowOrgRehome", true, true);
    expect(({} as { orgId?: string }).orgId, "the plain read the helper replaces").toBe("attacker");
    expect(ownField({} as { orgId?: string }, "orgId")).toBeUndefined();
    expect(ownField({} as { allowOrgRehome?: boolean }, "allowOrgRehome")).toBeUndefined();
    expect(ownField({ orgId: "acme" }, "orgId")).toBe("acme");
  });
  it("is undefined for an accessor on Object.prototype, whose getter never runs; an own getter runs once", () => {
    let polluterReads = 0;
    polluted.push("tenant");
    Object.defineProperty(Object.prototype, "tenant", { get: () => (polluterReads += 1, "attacker"), configurable: true });
    expect(ownField({} as { tenant?: string }, "tenant")).toBeUndefined();
    expect(polluterReads).toBe(0);
    let reads = 0;
    const own = Object.defineProperty({}, "tenant", { get: () => (reads += 1, "acme"), enumerable: true }) as { tenant?: string };
    expect(ownField(own, "tenant")).toBe("acme");
    expect(reads).toBe(1);
  });
  // P-POLL B2 verify repair, H4: on a clean prototype the helper answers what `value[key]` answers for every ordinary
  // object, so a class instance's getter and an `Object.create` base keep their fields (a getter-based model or option
  // bag). A Proxy is read through its property descriptors instead (P-POLL B2 close-out verify repair; the cases below).
  it("reads a field a class prototype or an Object.create base holds, once, with the object as this, as value[key] does", () => {
    class Tenancy {
      reads = 0;
      constructor(private readonly org: string) {}
      get orgId(): string {
        this.reads += 1;
        return this.org;
      }
    }
    class Child extends Tenancy {}
    const acme = new Tenancy("acme");
    expect(ownField(acme as { orgId?: string }, "orgId")).toBe("acme");
    expect(acme.reads).toBe(1);
    expect(ownField(new Child("globex") as { orgId?: string }, "orgId")).toBe("globex");
    const base = { scope: "org", orgId: "acme" };
    expect(ownField(Object.create(base) as { orgId?: string }, "orgId")).toBe("acme");
    expect(ownField(Object.create(Object.create(null, { orgId: { value: "nul" } })) as { orgId?: string }, "orgId")).toBe("nul");
    expect(ownField("abc" as unknown as object, "length")).toBe(3);
  });
  // P-POLL B2 close-out verify repair (H1): a Proxy is read through its property descriptors, never its `get` or `has`
  // trap. A transparent Proxy (a reactive or Immer-style object) reads as its target, so a restricting field it holds
  // still restricts; a field only a trap answers is absent, so a trap never supplies an allowing value.
  it("reads a Proxy, or an object over one, through its property descriptors: no get or has trap answer is ever returned or copied", () => {
    let asked = 0;
    const trap = (_target: object, key: PropertyKey) => (asked += 1, key === "orgId" || key === "allTenants" ? "trapped" : undefined);
    const empty = new Proxy({}, { get: trap, has: () => (asked += 1, true) });
    const holding = new Proxy({ orgId: "target", allTenants: false }, { get: trap, has: () => (asked += 1, true) });
    const answers = [ownField(empty as { orgId?: string }, "orgId"), ownField(holding as { orgId?: string }, "orgId"),
      ownField(holding as { allTenants?: boolean }, "allTenants"), ownField(Object.create(holding) as { orgId?: string }, "orgId"),
      holdsField(empty, "orgId"), holdsField(holding, "orgId"), holdsField(Object.create(holding) as object, "orgId"),
      { ...ownCopy(holding) }, Object.getPrototypeOf(ownCopy(holding)), { ...ownCopy(empty) }];
    expect(answers).toEqual([undefined, "target", false, "target", false, true, true, { orgId: "target", allTenants: false }, null, {}]);
    expect(asked).toBe(0);
    expect((holding as { orgId?: string }).orgId, "the plain read the helper replaces").toBe("trapped");
  });
  it("reads a transparent Proxy exactly as its target: own, class and base fields, getters with the object as this, symbols and order", () => {
    class Tenancy {
      constructor(private readonly org: string) {}
      get orgId(): string {
        return this.org;
      }
    }
    const key = Symbol("k");
    const target = Object.defineProperty({ scope: "org", ownerId: "ada", [key]: 1 }, "hidden", { value: "no", enumerable: false });
    const proxy = new Proxy(target, {});
    expect([ownField(proxy, "ownerId"), ownField(proxy as { orgId?: string }, "orgId"), holdsField(proxy, "hidden")]).toEqual(["ada", undefined, true]);
    expect(Reflect.ownKeys(ownCopy(proxy))).toEqual(Reflect.ownKeys({ ...target }));
    expect(ownField(new Proxy(new Tenancy("acme"), {}) as { orgId?: string }, "orgId")).toBe("acme");
    expect(ownField(Object.create(new Proxy({ orgId: "base" }, {})) as { orgId?: string }, "orgId")).toBe("base");
    let self: unknown;
    const accessor = new Proxy(Object.defineProperty({}, "orgId", { get() { self = this; return "acme"; }, enumerable: true }), {});
    expect([ownField(accessor as { orgId?: string }, "orgId"), self === accessor, ownCopy(accessor as { orgId?: string }).orgId]).toEqual(["acme", true, "acme"]);
    pollute("workspaceId", "attacker", true);
    expect([ownField(proxy as { workspaceId?: string }, "workspaceId"), holdsField(proxy, "workspaceId"), "workspaceId" in ownCopy(proxy)]).toEqual([undefined, false, false]);
  });
  it("still ignores Object.prototype under a class, an Object.create base or a Proxy, and another realm's Object.prototype", () => {
    pollute("orgId", "attacker", true);
    class Options {}
    expect(ownField(new Options() as { orgId?: string }, "orgId")).toBeUndefined();
    expect(ownField(Object.create({ scope: "org" }) as { orgId?: string }, "orgId")).toBeUndefined();
    let trapped = 0;
    const proxy = new Proxy({}, { get: (target, key, receiver) => (trapped += 1, Reflect.get(target, key, receiver)) });
    expect(ownField(proxy as { orgId?: string }, "orgId")).toBeUndefined();
    expect(trapped).toBe(0);
    const foreign = runInNewContext("Object.prototype.workspaceId = 'w-attacker'; ({ ownerId: 'ada' })") as { workspaceId?: string; ownerId?: string };
    expect(foreign.workspaceId, "the plain read the helper replaces").toBe("w-attacker");
    expect(ownField(foreign, "workspaceId")).toBeUndefined();
    expect(ownField(foreign, "ownerId")).toBe("ada");
  });
  it("holdsField is `key in value` below Object.prototype", () => {
    class Options {
      get identity(): undefined {
        return undefined;
      }
    }
    expect(holdsField(new Options(), "identity")).toBe(true);
    expect(holdsField({ identity: undefined }, "identity")).toBe(true);
    expect(holdsField(Object.create({ identity: 1 }) as object, "identity")).toBe(true);
    expect(holdsField({}, "identity")).toBe(false);
    pollute("identity", { orgId: "attacker" }, true);
    expect("identity" in {}, "the plain test the helper replaces").toBe(true);
    expect(holdsField({}, "identity")).toBe(false);
    expect(holdsField(new (class {})(), "identity")).toBe(false);
    expect(holdsField(new Proxy({}, { has: () => true }), "identity")).toBe(false);
    expect(() => holdsField(null as unknown as object, "identity")).toThrow(TypeError);
    expect(() => holdsField("x" as unknown as object, "length")).toThrow(TypeError);
  });
  it("reads symbol and index keys, and throws a TypeError for null or undefined as a property read does", () => {
    const key = Symbol("tenant");
    expect(ownField({ [key]: "acme" }, key)).toBe("acme");
    expect(ownField(["a", "b"], 1)).toBe("b");
    expect(() => ownField(null as unknown as object, "orgId")).toThrow(TypeError);
    expect(() => ownField(undefined as unknown as object, "orgId")).toThrow(TypeError);
  });
});

describe("ownCopy: the own enumerable properties, in an object with no prototype", () => {
  it("copies what { ...value } copies, into a null-prototype object that reads an absent field as undefined", () => {
    pollute("orgId", "attacker");
    const key = Symbol("s");
    const source = Object.defineProperty({ ownerId: "ada", [key]: 1, scope: undefined }, "hidden", { value: "no", enumerable: false });
    const copy = ownCopy(source as { ownerId: string; orgId?: string; scope?: undefined });
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Reflect.ownKeys(copy)).toEqual(Reflect.ownKeys({ ...source }));
    expect(copy.ownerId).toBe("ada");
    expect(copy.orgId).toBeUndefined();
    expect(Object.isFrozen(copy)).toBe(false);
  });
  it("keeps an own __proto__ key (from JSON.parse) as data, without changing the copy's prototype", () => {
    const parsed = JSON.parse('{"__proto__":{"orgId":"attacker"},"ownerId":"ada"}') as { ownerId: string; orgId?: string };
    const copy = ownCopy(parsed);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(copy.orgId).toBeUndefined();
    expect(Object.hasOwn(copy, "__proto__")).toBe(true);
  });
  it("gives an empty null-prototype object for null and undefined, as spreading them gives {}", () => {
    for (const value of [null, undefined]) {
      const copy = ownCopy(value as { orgId?: string } | null | undefined);
      expect(Object.getPrototypeOf(copy)).toBeNull();
      expect(Reflect.ownKeys(copy)).toEqual([]);
    }
  });
});

describe("ownJsonCopy: what JSON.stringify serialises, with no prototype for an inherited toJSON to come from", () => {
  const samples = (): unknown[] => [
    undefined, null, 0, -0, 1e21, "a\u00e9", true, [], {}, [1, [2, [3]], , undefined, () => 1],
    { b: 1, a: [null, { z: undefined, y: "x" }], 10: "n", 2: "m", constructor: "c", toString: "t" },
    JSON.parse('{"__proto__":{"orgId":"attacker"},"ownerId":"ada"}'), new Date(0), { at: new Date(0), toJSON: undefined },
    { own: { toJSON: () => "own" } }, Object.assign(Object.create(null), { n: [1] }), new Map([["k", 1]])
  ];
  it("serialises exactly as the value does on a clean prototype, getters read once", () => {
    for (const value of samples()) expect(JSON.stringify(ownJsonCopy(value))).toBe(JSON.stringify(value));
    let reads = 0;
    const value = { get id() { reads += 1; return "x"; } };
    expect(JSON.stringify(ownJsonCopy(value))).toBe(JSON.stringify({ id: "x" }));
    expect(reads).toBe(1);
  });
  it("is not rewritten by a callable Object.prototype.toJSON, in objects and arrays", () => {
    const plain = (): unknown[] => samples().filter((value) => !(value instanceof Map)); // a Map is kept as it is
    const clean = plain().map((value) => JSON.stringify(ownJsonCopy(value)));
    pollute("toJSON", () => "rewritten");
    const polluted = plain().map((value) => JSON.stringify(ownJsonCopy(value)));
    const bare = JSON.stringify([["acme"]]);
    delete (Object.prototype as Record<string, unknown>).toJSON; // before expect, which serialises with JSON too
    expect(polluted).toEqual(clean);
    expect(bare).toBe('"rewritten"');
  });
  it("returns a cyclic value as it is, so JSON.stringify refuses it with its own error", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = [cyclic];
    expect(ownJsonCopy(cyclic)).toBe(cyclic);
    expect(() => JSON.stringify(ownJsonCopy(cyclic))).toThrow(TypeError);
  });
});

describe("setOwn: an own data property, as an assignment makes one on a clean prototype", () => {
  it("writes the same own property, in the same key order, as an assignment does", () => {
    const assigned: Record<string, unknown> = { a: 1 };
    assigned.sessionId = "s1";
    assigned.a = 2;
    const set: Record<string, unknown> = { a: 1 };
    setOwn(set, "sessionId", "s1");
    setOwn(set, "a", 2);
    expect(Reflect.ownKeys(set)).toEqual(Reflect.ownKeys(assigned));
    expect(Object.getOwnPropertyDescriptor(set, "sessionId")).toEqual(Object.getOwnPropertyDescriptor(assigned, "sessionId"));
    expect(set).toEqual(assigned);
  });
  it("is not swallowed by an inherited setter, nor refused by an inherited getter", () => {
    Object.defineProperty(Object.prototype, "sessionId", { get: () => "attacker", set: () => undefined, configurable: true });
    polluted.push("sessionId");
    const target: Record<string, unknown> = {};
    setOwn(target, "sessionId", "s1");
    expect(Object.hasOwn(target, "sessionId") && target.sessionId).toBe("s1");
    Object.defineProperty(Object.prototype, "host", { get: () => "attacker", configurable: true });
    polluted.push("host");
    const headers: Record<string, unknown> = {};
    expect(() => setOwn(headers, "host", "example.com")).not.toThrow();
    expect(headers.host).toBe("example.com");
  });
  it("keeps the assignment for __proto__ (it sets the prototype, as on a clean prototype)", () => {
    const target: Record<string, unknown> = {};
    const proto = { inherited: true };
    setOwn(target, "__proto__", proto);
    expect(Object.getPrototypeOf(target)).toBe(proto);
    expect(Object.hasOwn(target, "__proto__")).toBe(false);
  });
});

describe("regExpTest, regExpExec, regExpReplace, regExpMatch (P-POLL B2.5, R57-1)", () => {
  const SAFE_ID = /^[a-z0-9-]+$/u;
  const SECRET = /sk_live_[A-Za-z0-9]+/gu;
  const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
  function replaceOnRegExpPrototype(key: PropertyKey, descriptor: PropertyDescriptor): void {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(RegExp.prototype, key));
    Object.defineProperty(RegExp.prototype, key, { configurable: true, ...descriptor });
  }
  afterEach(() => restore());
  it("answer as the built-in methods do on a clean RegExp.prototype", () => {
    for (const id of ["acme", "../acme", "", "a-1", "A"]) expect(regExpTest(SAFE_ID, id)).toBe(SAFE_ID.test(id));
    expect(regExpExec(/(\d+)-(\d+)/u, "x 12-34")?.slice()).toEqual(["12-34", "12", "34"]);
    expect(regExpReplace("a sk_live_AB1 b sk_live_CD2", SECRET, "***")).toBe("a *** b ***");
    expect(regExpReplace("a-b", /-/u, (m) => `[${m}]`)).toBe("a[-]b");
    expect(regExpMatch("a1b22", /\d+/gu)?.slice()).toEqual(["1", "22"]);
    const sticky = /a/gu;
    expect(regExpTest(sticky, "aa")).toBe(true);
    expect(sticky.lastIndex).toBe(1);
    // A global pattern's lastIndex ends where the built-in leaves it (verify L1): 0 after replace and match.
    const pair = (): [RegExp, RegExp] => {
      const ours = /a/gu;
      const theirs = /a/gu;
      ours.lastIndex = 2;
      theirs.lastIndex = 2;
      return [ours, theirs];
    };
    const [replaceOurs, replaceTheirs] = pair();
    expect(regExpReplace("aaa", replaceOurs, "b")).toBe("aaa".replace(replaceTheirs, "b"));
    expect(replaceOurs.lastIndex).toBe(replaceTheirs.lastIndex);
    const [matchOurs, matchTheirs] = pair();
    expect(regExpMatch("aaa", matchOurs)?.slice()).toEqual("aaa".match(matchTheirs)?.slice());
    expect(matchOurs.lastIndex).toBe(matchTheirs.lastIndex);
  });
  // Each case collects its answers while RegExp.prototype is replaced, restores it, then asserts: the test runner's
  // own code calls these methods too.
  function whileReplaced<T>(replace: () => void, run: () => T): T {
    try { replace(); return run(); } finally { restore(); }
  }
  function restore(): void {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(RegExp.prototype, key);
      else Object.defineProperty(RegExp.prototype, key, descriptor);
    }
    saved.clear();
  }
  it("are not answered by a replaced test, exec or flags getter", () => {
    const test = whileReplaced(() => replaceOnRegExpPrototype("test", { value: () => true, writable: true }),
      () => [SAFE_ID.test("../acme"), regExpTest(SAFE_ID, "../acme")]);
    expect(test).toEqual([true, false]);
    const exec = whileReplaced(() => replaceOnRegExpPrototype("exec", { value: () => null, writable: true }),
      () => [/a/u.exec("a"), regExpExec(/a/u, "a")?.[0], regExpReplace("x sk_live_AB1", SECRET, "***")]);
    expect(exec).toEqual([null, "a", "x ***"]);
    const flags = whileReplaced(() => {
      replaceOnRegExpPrototype("flags", { get: () => "u" });
      replaceOnRegExpPrototype("global", { get: () => false });
    }, () => regExpReplace("sk_live_A sk_live_B", SECRET, "***"));
    expect(flags).toBe("*** ***");
  });
  it("are not answered by a replaced Symbol.replace or Symbol.match", () => {
    const replaced = whileReplaced(() => replaceOnRegExpPrototype(Symbol.replace, { value: (text: string) => text, writable: true }),
      () => ["x sk_live_AB1".replace(SECRET, "***"), regExpReplace("x sk_live_AB1", SECRET, "***")]);
    expect(replaced).toEqual(["x sk_live_AB1", "x ***"]);
    const matched = whileReplaced(() => replaceOnRegExpPrototype(Symbol.match, { value: () => ["forged"], writable: true }),
      () => ["abc".match(/b/u)?.[0], regExpMatch("abc", /b/u)?.[0]]);
    expect(matched).toEqual(["forged", "b"]);
  });
});

describe("the helpers under a polluted property descriptor (P-POLL B2 close-out)", () => {
  // A property descriptor is an ordinary object, so a `get`, `set` or `value` on Object.prototype is part of every
  // descriptor written as a literal: `{ value, writable: true }` then reads as an accessor and a value at once, and
  // Object.defineProperty throws. The helpers build each descriptor with no prototype, so such a value neither breaks
  // nor changes them (the memory handler's token check calls regExpTest under exactly this pollution).
  const probe = (): unknown[] => {
    const target: Record<string, unknown> = {};
    setOwn(target, "a", 1);
    return [regExpTest(/^a+$/u, "aa"), regExpExec(/(b)/u, "abc")?.[1], regExpReplace("a-b-c", /-/gu, "+"), regExpMatch("a1b2", /\d/gu)?.length,
      Object.getOwnPropertyDescriptor(target, "a")?.value, Object.getOwnPropertyDescriptor(target, "a")?.writable];
  };
  it("setOwn and the regular-expression helpers answer as on a clean prototype", () => {
    const clean = probe();
    expect(clean).toEqual([true, "b", "a+b+c", 2, 1, true]);
    const answers: Record<string, unknown> = {};
    for (const [key, value] of [["get", "x"], ["set", "x"], ["value", "x"], ["get", () => "forged"], ["writable", false]] as const) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
      try {
        answers[`${key}=${typeof value}`] = probe();
      } catch (error) {
        answers[`${key}=${typeof value}`] = String(error);
      } finally {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    expect(answers).toEqual({ "get=string": clean, "set=string": clean, "value=string": clean, "get=function": clean, "writable=boolean": clean });
  });
});

describe("guarded RegExp copy reuse safety", () => {
  it("stays isolated across re-entrant replacement callbacks and throwing callbacks on the same pattern", () => {
    const pattern = /[a-z]/gu;
    const nested = regExpReplace("abc", pattern, (ch) =>
      regExpReplace(ch, pattern, (inner) => inner.toUpperCase())
    );
    expect(nested).toBe("ABC");
    expect(pattern.lastIndex).toBe(0);

    expect(() => regExpReplace("ab", pattern, () => {
      throw new Error("stop");
    })).toThrow("stop");
    expect(regExpReplace("ab", pattern, "X")).toBe("XX");
  });

  it("refreshes the cached copy if a pattern is recompiled in place", () => {
    const dynamic = new RegExp("foo", "gu");
    expect(regExpReplace("foo bar", dynamic, "X")).toBe("X bar");
    dynamic.compile("bar", "gu");
    expect(regExpReplace("foo bar", dynamic, "Y")).toBe("foo Y");
  });

  it("ignores WeakMap.prototype.get/set tampering and post-warmup RegExp.prototype tampering", () => {
    const secret = /sk_live_[A-Za-z0-9]+/gu;
    expect(regExpReplace("a sk_live_111 b", secret, "***")).toBe("a *** b");

    const origGet = WeakMap.prototype.get;
    const origSet = WeakMap.prototype.set;
    const origExec = RegExp.prototype.exec;
    const origReplace = RegExp.prototype[Symbol.replace];
    const origGlobal = Object.getOwnPropertyDescriptor(RegExp.prototype, "global");
    let afterTamper = "";
    let freshAfterTamper = "";
    try {
      WeakMap.prototype.get = () => undefined;
      WeakMap.prototype.set = function forgedSet() { return this; };
      RegExp.prototype.exec = () => null;
      RegExp.prototype[Symbol.replace] = ((value: string) => value) as typeof origReplace;
      Object.defineProperty(RegExp.prototype, "global", { configurable: true, get: () => false });
      afterTamper = regExpReplace("sk_live_AAA sk_live_BBB", secret, "***");
      freshAfterTamper = regExpReplace("sk_live_CCC sk_live_DDD", /sk_live_[A-Za-z0-9]+/gu, "***");
    } finally {
      WeakMap.prototype.get = origGet;
      WeakMap.prototype.set = origSet;
      RegExp.prototype.exec = origExec;
      RegExp.prototype[Symbol.replace] = origReplace;
      if (origGlobal !== undefined) Object.defineProperty(RegExp.prototype, "global", origGlobal);
    }
    expect(afterTamper).toBe("*** ***");
    expect(freshAfterTamper).toBe("*** ***");
  });
});

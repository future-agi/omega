/**
 * P-POLL B2 close-out (R57-1), @omega/memory: the memory HTTP handler's token check (remote-memory-handler-options.ts
 * tokenProblem, `HEADER_SAFE`), which B2.md (B2.5 (a)) lists as a HIGH candidate. A token with a line break or a
 * control character can never arrive in an HTTP header, so the handler refuses it at construction rather than serve
 * with a credential no client can send. With `RegExp.prototype.test` replaced to accept it, the check passed.
 *
 * The case runs on a clean RegExp.prototype first (the control, pinned), then with `HEADER_SAFE`'s `test` replaced
 * (only for that source), restores it, and expects the clean answer again. At 706c56c75 the replaced half answers what
 * the replacement says; here it does not. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2). The
 * token values are fixtures built in the test, and the refusal never names them.
 */
import { describe, expect, it } from "vitest";
import { checkedToken, tokenProblem } from "../remote-memory-handler-options.js";

const CONTROL = "control, clean RegExp.prototype";
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const HEADER_SAFE_SOURCE = "^[\\t\\x20-\\x7e\\x80-\\xff]*$";

function whileForgedTest<T>(source: string, answer: boolean, run: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(RegExp.prototype, "test")!;
  const original = saved.value as (this: RegExp, value: string) => boolean;
  Object.defineProperty(RegExp.prototype, "test", {
    ...saved,
    value: function forged(this: RegExp, value: string) {
      return sourceGetter.call(this) === source ? answer : original.call(this, value);
    }
  });
  try {
    return run();
  } finally {
    Object.defineProperty(RegExp.prototype, "test", saved);
  }
}
const outcome = (run: () => unknown): string => {
  try {
    run();
    return "accepted";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("R57-1: the memory HTTP handler's token check (tokenProblem, HEADER_SAFE)", () => {
  const token = ["tok", "en"].join("\n") + "-fixture";
  it("a token with a line break is refused when RegExp.prototype.test says it is header-safe", () => {
    const clean = [tokenProblem(token, "token"), outcome(() => checkedToken(token, "createMemoryHttpHandler"))];
    expect(clean[0], CONTROL).toMatch(/^token must hold only characters an HTTP header can carry/u);
    expect(clean[1], CONTROL).toMatch(/^createMemoryHttpHandler: token must hold only characters/u);
    expect(String(clean[0]).includes(token) || String(clean[1]).includes(token), CONTROL).toBe(false);
    const forged = whileForgedTest(HEADER_SAFE_SOURCE, true,
      () => [tokenProblem(token, "token"), outcome(() => checkedToken(token, "createMemoryHttpHandler"))]);
    expect(forged).toEqual(clean);
  });
  it("a header-safe token is still accepted when RegExp.prototype.test refuses it", () => {
    const safe = ["hex", "0123456789abcdef"].join("-");
    expect(tokenProblem(safe, "token"), CONTROL).toBeUndefined();
    expect(whileForgedTest(HEADER_SAFE_SOURCE, false, () => tokenProblem(safe, "token"))).toBeUndefined();
  });
});

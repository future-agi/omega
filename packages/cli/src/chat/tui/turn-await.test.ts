import { describe, expect, it } from "vitest";
import { awaitUnlessStopped } from "./turn-await.js";

const never = <T>(): Promise<T> => new Promise<T>(() => {});

describe("awaitUnlessStopped — a turn stops waiting on a slow pre-provider step", () => {
  it("passes a value through untouched", async () => {
    await expect(awaitUnlessStopped(Promise.resolve(42), {})).resolves.toEqual({ kind: "value", value: 42 });
  });

  it("stops waiting the moment the turn is cancelled", async () => {
    const controller = new AbortController();
    const pending = awaitUnlessStopped(never<number>(), { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: "aborted" });
  });

  it("an already-cancelled turn does not wait at all", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(awaitUnlessStopped(never<number>(), { signal: controller.signal })).resolves.toEqual({ kind: "aborted" });
  });

  it("gives up on a best-effort step after its deadline", async () => {
    await expect(awaitUnlessStopped(never<number>(), { timeoutMs: 5 })).resolves.toEqual({ kind: "timeout" });
  });

  it("still surfaces a genuine failure that lands first", async () => {
    await expect(awaitUnlessStopped(Promise.reject(new Error("store down")), { timeoutMs: 1_000 })).rejects.toThrow("store down");
  });

  it("a late rejection after the turn stopped waiting is observed, never unhandled", async () => {
    const controller = new AbortController();
    let rejectLate: (error: Error) => void = () => {};
    const late = new Promise<number>((_resolve, reject) => { rejectLate = reject; });
    const pending = awaitUnlessStopped(late, { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: "aborted" });
    rejectLate(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});

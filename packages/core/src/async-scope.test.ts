import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AsyncScope } from "./async-scope.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AsyncScope", () => {
  it("keeps parallel runs of one scope apart, also after an await", async () => {
    const scope = new AsyncScope<string>();
    const read = (value: string, ms: number) =>
      scope.run(value, async () => {
        const before = scope.getStore();
        await wait(ms);
        return [before, scope.getStore()];
      });
    await expect(Promise.all([read("a", 8), read("b", 2), read("c", 5)])).resolves.toEqual([
      ["a", "a"],
      ["b", "b"],
      ["c", "c"],
    ]);
    expect(scope.getStore()).toBeUndefined();
  });

  it("neither shows nor hides the value of another scope that is open around it", async () => {
    const outer = new AsyncScope<string>();
    const inner = new AsyncScope<string>();
    await outer.run("outer", async () => {
      expect(inner.getStore()).toBeUndefined();
      await inner.run("inner", async () => {
        await wait(1);
        expect([outer.getStore(), inner.getStore()]).toEqual(["outer", "inner"]);
      });
      expect([outer.getStore(), inner.getStore()]).toEqual(["outer", undefined]);
    });
  });

  it("gives the outer value back when one scope is nested in itself, with other scopes in between", async () => {
    const scope = new AsyncScope<number>();
    const other = new AsyncScope<string>();
    await scope.run(1, () =>
      other.run("x", async () => {
        await scope.run(2, async () => {
          await wait(1);
          expect([scope.getStore(), other.getStore()]).toEqual([2, "x"]);
          expect(() =>
            scope.run(3, () => {
              throw new Error("stop");
            }),
          ).toThrow("stop");
          expect(scope.getStore()).toBe(2);
        });
        expect([scope.getStore(), other.getStore()]).toEqual([1, "x"]);
      }),
    );
  });

  it("does not fall back to the outer value when the inner one is undefined", () => {
    const scope = new AsyncScope<string | undefined>();
    scope.run("outer", () => scope.run(undefined, () => expect(scope.getStore()).toBeUndefined()));
  });

  it("leaves only its own value out with exit", async () => {
    const scope = new AsyncScope<string>();
    const other = new AsyncScope<string>();
    await scope.run("a", () =>
      other.run("b", async () => {
        await scope.exit(async () => {
          await wait(1);
          expect([scope.getStore(), other.getStore()]).toEqual([undefined, "b"]);
        });
        expect([scope.getStore(), other.getStore()]).toEqual(["a", "b"]);
      }),
    );
  });

  it("keeps the outer value hidden after a run inside exit has ended", async () => {
    const scope = new AsyncScope<string>();
    await scope.run("outer", async () => {
      await scope.exit(async () => {
        await scope.run("inner", async () => {
          await wait(1);
          expect(scope.getStore()).toBe("inner");
        });
        expect(scope.getStore()).toBeUndefined();
        await wait(1);
        expect(scope.getStore()).toBeUndefined();
      });
      expect(scope.getStore()).toBe("outer");
    });
  });

  it("passes arguments on, and a callback that comes after the end of its run still sees the value of that run", async () => {
    const scope = new AsyncScope<string>();
    let late: Promise<string | undefined> | undefined;
    const sum = scope.run(
      "first",
      (a: number, b: number) => {
        late = wait(5).then(() => scope.getStore());
        return a + b;
      },
      2,
      3,
    );
    expect(sum).toBe(5);
    await scope.run("second", async () => {
      await expect(late).resolves.toBe("first");
      expect(scope.getStore()).toBe("second");
    });
  });

  it("uses one AsyncLocalStorage for every scope", () => {
    const storages = new Set<unknown>();
    const run = AsyncLocalStorage.prototype.run;
    vi.spyOn(AsyncLocalStorage.prototype, "run").mockImplementation(function (
      this: AsyncLocalStorage<unknown>,
      ...args
    ) {
      storages.add(this);
      return Reflect.apply(run, this, args);
    });
    for (let index = 0; index < 50; index += 1)
      new AsyncScope<number>().run(index, () => undefined);
    expect(storages.size).toBe(1);
  });

  it("does not grow when each run is started from inside the one before", async () => {
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc") as () => void;
    let open = 0;
    const run = AsyncLocalStorage.prototype.run;
    vi.spyOn(AsyncLocalStorage.prototype, "run").mockImplementation(function (
      this: AsyncLocalStorage<unknown>,
      ...args
    ) {
      open = (args[0] as readonly unknown[]).length;
      return Reflect.apply(run, this, args);
    });
    const same = new AsyncScope<number>();
    const again = async (left: number): Promise<void> => {
      if (left > 0) await same.run(left, () => again(left - 1));
    };
    await again(200);
    expect(open).toBe(1);

    // A new owner for each run, and the next run starts on the async path of the last one, which has ended.
    const values: WeakRef<object>[] = [];
    let next: Promise<void> = Promise.resolve();
    const start = (left: number): void => {
      const value = { left };
      values.push(new WeakRef(value));
      next = new AsyncScope<object>().run(value, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        if (left % 20 === 0) collect();
        if (left > 0) setImmediate(() => start(left - 1));
      });
    };
    start(200);
    await vi.waitFor(() => expect(values).toHaveLength(201), { timeout: 10_000 });
    await next;
    await wait(5);
    collect();
    expect(open).toBeLessThan(60);
    expect(values.filter((value) => value.deref() !== undefined).length).toBeLessThan(60);
  });
});

import { describe, expect, it } from "vitest";
import { createCommandScopes, newCommandScope } from "./command-scope.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function scopes() {
  return createCommandScopes({ clean: (raw) => raw.trim() });
}

describe("command scopes", () => {
  it("attributes every write to the command whose async context it runs in, across awaits", async () => {
    const s = scopes();
    const slow = newCommandScope(new AbortController().signal);
    const quick = newCommandScope(new AbortController().signal);
    const slowRun = s.run(slow, async () => {
      s.write("slow: one ");
      await tick();
      s.write("slow: two");
    });
    await s.run(quick, async () => { s.write("quick: done"); });
    await slowRun;
    expect(s.settle(quick)).toBe("quick: done");
    expect(s.settle(slow)).toBe("slow: one slow: two");
  });

  it("drops writes made outside any command", () => {
    const s = scopes();
    s.write("an approval card during a model turn");
    expect(s.current()).toBeUndefined();
  });

  it("posts a settled command's output exactly ONCE: work it started can neither add to it nor re-post it", async () => {
    const s = scopes();
    const scope = newCommandScope(new AbortController().signal);
    let lateWork: Promise<void> = Promise.resolve();
    await s.run(scope, async () => {
      s.write("the command's whole output");
      // Something the command started that outlives it, and inherits its async context.
      lateWork = (async () => {
        await tick();
        s.write("a late line");
        // A later approval raised from this context flushes "progress" before its overlay.
        expect(s.takeBeforeQuestion()).toBeUndefined();
        expect(s.current()).toBeUndefined();
      })();
    });
    expect(s.settle(scope)).toBe("the command's whole output");
    await lateWork;
    expect(scope.output).toEqual([]);
    expect(s.settle(scope)).toBe("");
  });

  it("takes what a running command printed before it asks a question, and marks the rest as a remainder", async () => {
    const s = scopes();
    const scope = newCommandScope(new AbortController().signal);
    await s.run(scope, async () => {
      s.write("plan card");
      expect(s.takeBeforeQuestion()).toBe("plan card");
      expect(s.takeBeforeQuestion()).toBeUndefined(); // nothing new since
      s.write("step 1 done");
    });
    expect(scope.flushed).toBe(true);
    expect(s.settle(scope)).toBe("step 1 done");
  });

  it("posts nothing before a question once the command was stopped", async () => {
    const s = scopes();
    const controller = new AbortController();
    const scope = newCommandScope(controller.signal);
    await s.run(scope, async () => {
      s.write("half a card");
      controller.abort();
      expect(s.takeBeforeQuestion()).toBeUndefined();
    });
  });

  it("keeps each command's pending model turn and provider rebind its own", async () => {
    const s = scopes();
    const a = newCommandScope(new AbortController().signal);
    const b = newCommandScope(new AbortController().signal);
    await Promise.all([
      s.run(a, async () => { await tick(); s.current()!.pendingTurnInput = "run the loaded prompt"; }),
      s.run(b, async () => { s.current()!.providerRebound = true; }),
    ]);
    expect(a.pendingTurnInput).toBe("run the loaded prompt");
    expect(b.pendingTurnInput).toBeUndefined();
    expect(a.providerRebound).toBe(false);
    expect(b.providerRebound).toBe(true);
  });

  it("feeds the progress hook with each write", async () => {
    const s = scopes();
    const seen: string[] = [];
    const scope = newCommandScope(new AbortController().signal, (chunk) => seen.push(chunk));
    await s.run(scope, async () => { s.write("Compacting 12 earlier message(s)…"); });
    expect(seen).toEqual(["Compacting 12 earlier message(s)…"]);
  });
});

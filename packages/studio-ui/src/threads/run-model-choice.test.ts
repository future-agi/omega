import { describe, expect, it } from "vitest";
import { entryRunBody } from "./run-target.js";

describe("a run started from the page with a chosen model", () => {
  it("entryRunBody carries the chosen model on thread and stateless runs", () => {
    const options = { model: "local:alt" } as Parameters<typeof entryRunBody>[3];
    const onThread = entryRunBody("e", "hi", { kind: "thread", threadId: "t" }, options);
    expect(Object.hasOwn(onThread, "model") && (onThread as { model?: string }).model).toBe("local:alt");
    const stateless = entryRunBody("e", "hi", { kind: "stateless" }, options) as { model?: string; entry?: string };
    expect(stateless.model).toBe("local:alt");
    expect(stateless.entry).toBe("e");
    expect(Object.hasOwn(entryRunBody("e", "hi", { kind: "thread", threadId: "t" }, {}), "model")).toBe(false);
  });
});

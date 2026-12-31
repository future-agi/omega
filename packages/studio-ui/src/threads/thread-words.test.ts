// Thread names, the recency window and the list query the rail sends.
import { describe, expect, it } from "vitest";
import { filtersActive, NO_FILTERS, STATUS_FILTERS, threadName, threadQuery, withinRecency } from "./thread-words.js";

describe("threads in the rail", () => {
  it("are named", () => {
    expect(threadName({ id: "thread_43b56999-7e6b", name: "thread_43b56999-7e6b" })).toBe("Chat 43b569");
    expect(threadName({ id: "thread_1", name: "Thread 3" })).toBe("Thread 3");
  });

  it("filter by status on the server and by recency on what it returned; Paused is a status of its own", () => {
    expect(STATUS_FILTERS.map((item) => item.label)).toEqual(["Any status", "Running", "Waiting for you", "Paused", "Interrupted", "Failed", "Idle"]);
    expect(threadQuery("checkout", { ...NO_FILTERS, status: "error", search: " ada " })).toEqual({
      entry: "checkout", status: "error", search: "ada", sort: "updatedAt", order: "desc", limit: "100", offset: "0"
    });
    expect(threadQuery("checkout", { ...NO_FILTERS, scope: "all" })).not.toHaveProperty("entry");
    expect(threadQuery("checkout", { ...NO_FILTERS, status: "error", search: " ada " }, 100, 100)).toEqual({
      entry: "checkout", status: "error", search: "ada", sort: "updatedAt", order: "desc", limit: "100", offset: "100"
    });
    expect(threadQuery("checkout", { ...NO_FILTERS, scope: "all" }, 100, 100)).toEqual({
      sort: "updatedAt", order: "desc", limit: "100", offset: "100"
    });
    const now = Date.parse("2026-10-13T12:00:00.000Z");
    const threads = [{ updatedAt: "2026-10-13T11:30:00.000Z" }, { updatedAt: "2026-10-13T02:00:00.000Z" }, { updatedAt: "2026-10-01T00:00:00.000Z" }];
    expect(withinRecency(threads, "hour", now)).toHaveLength(1);
    expect(withinRecency(threads, "day", now)).toHaveLength(2);
    expect(withinRecency(threads, "any", now)).toHaveLength(3);
  });
  it("reaches a state value inside another by a dot path, as the shown field does", () => {
    const values = (stateKey: string, stateValue: string) => threadQuery("support", { ...NO_FILTERS, stateKey, stateValue }).values;
    expect(values("state.title", "Original title")).toBe('{"state":{"title":"Original title"}}');
    expect(values(" input.order.id ", "17")).toBe('{"input":{"order":{"id":17}}}');
    expect(values("title", "Original title")).toBe('{"title":"Original title"}');
    // No path: it is taken as it stands.
    expect(values("a..b", "x")).toBe('{"a..b":"x"}');
  });
  it("sends a state key = value pair as values, and a valid shown field as extract under the alias shown", () => {
    const f = { ...NO_FILTERS, stateKey: "topic", stateValue: "billing", shownField: "items.0" } as never;
    expect(threadQuery("checkout", f)).toEqual({
      entry: "checkout", values: '{"topic":"billing"}', extract: '{"shown":"items.0"}', sort: "updatedAt", order: "desc", limit: "100", offset: "0"
    });
    expect(threadQuery("checkout", { ...NO_FILTERS, stateKey: "topic", stateValue: "3" } as never).values).toBe('{"topic":3}');
    for (const bad of ["items.", ".a"]) {
      expect(Object.hasOwn(threadQuery("checkout", { ...NO_FILTERS, shownField: bad } as never), "extract")).toBe(false);
    }
    expect(filtersActive({ ...NO_FILTERS, shownField: "topic" } as never)).toBe(false);
    expect(filtersActive({ ...NO_FILTERS, stateKey: "topic" } as never)).toBe(true);
  });
});

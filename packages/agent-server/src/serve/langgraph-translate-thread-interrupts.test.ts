// LangGraph-wire: a thread search's `interrupts` map ({task id: its interrupts}). A task id is the caller's graph's own word, so every
// id, `__proto__` included, must reach the JSON answer as its own key.
import { describe, expect, it } from "vitest";
import type { StudioLangGraphThreadState } from "@omega/studio-protocol";
import { toLangGraphThreadInterrupts } from "./mounts/langgraph/translate.js";

function native(tasks: ReadonlyArray<{ id: string; interrupts: ReadonlyArray<{ value: unknown; id: string }> }>): StudioLangGraphThreadState {
  return {
    values: {}, next: [], checkpoint: { thread_id: "t", checkpoint_ns: "", checkpoint_id: "c" }, metadata: {}, created_at: null, parent_checkpoint: null,
    tasks: tasks.map(task => ({ id: task.id, name: "node", path: [], error: null, interrupts: task.interrupts, result: null })),
    interrupts: tasks.flatMap(task => task.interrupts)
  } as unknown as StudioLangGraphThreadState;
}

describe("toLangGraphThreadInterrupts", () => {
  it("TRANSLATE-THREAD-INTERRUPTS-PROTO-ID: a task id `__proto__` is its own key in the answer and survives JSON", () => {
    const out = toLangGraphThreadInterrupts(native([{ id: "__proto__", interrupts: [{ value: "approve?", id: "i-1" }] }, { id: "task-2", interrupts: [{ value: 2, id: "i-2" }] }]));
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(Object.keys(out)).toEqual(["__proto__", "task-2"]);
    expect(Object.hasOwn(JSON.parse(JSON.stringify(out)) as object, "__proto__")).toBe(true);
    expect(JSON.stringify(out)).toBe('{"__proto__":[{"value":"approve?","id":"i-1"}],"task-2":[{"value":2,"id":"i-2"}]}');
    // The answer's prototype is untouched: the id did not become the object's prototype.
    expect(Object.getPrototypeOf(out)).not.toEqual([{ value: "approve?", id: "i-1" }]);
  });

  it("guard: ordinary task ids map to their interrupts; tasks with none are left out; no native state is {}", () => {
    const out = toLangGraphThreadInterrupts(native([{ id: "a", interrupts: [{ value: { q: 1 }, id: "i-a" }] }, { id: "b", interrupts: [] }]));
    expect(JSON.stringify(out)).toBe('{"a":[{"value":{"q":1},"id":"i-a"}]}');
    expect(out).toEqual({ a: [{ value: { q: 1 }, id: "i-a" }] });
    expect(JSON.stringify(toLangGraphThreadInterrupts(undefined))).toBe("{}");
    expect(JSON.stringify(toLangGraphThreadInterrupts(native([])))).toBe("{}");
  });
});

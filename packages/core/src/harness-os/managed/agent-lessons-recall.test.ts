import { describe, expect, it } from "vitest";

import type { MemoryEvent } from "../../harness-os-memory-event-log.js";
import { recallAgentLessons } from "./agent-lessons-recall.js";
import {
  actionLessonMemoryAppend,
  ACTION_LESSON_TAG,
  OMEGA_TRANSFERABLE_ACTION_LESSON_PROTOCOL,
  type TransferableActionLesson
} from "./action-lesson.js";

/** Build a MemoryEvent the way appendScopedMemory would store an action-lesson append. */
function lessonEvent(lesson: TransferableActionLesson): MemoryEvent {
  const append = actionLessonMemoryAppend(lesson);
  return {
    kind: "lesson",
    content: { ...(append.text !== undefined ? { text: append.text } : {}), ...(append.data !== undefined ? { data: append.data } : {}) },
    tags: append.tags
  } as unknown as MemoryEvent;
}

const LESSON: TransferableActionLesson = {
  protocol: OMEGA_TRANSFERABLE_ACTION_LESSON_PROTOCOL,
  key: "tools-export-records-render-chart",
  title: "Independently verified action shape",
  summary: "Independently verified transferable sequence with 2 step(s).",
  commands: ["export_records(object{format:string})", "render_chart(object{series:array<number>})"],
  steps: [
    {
      tool: "export_records",
      argumentShape: [{ kind: "object", fields: [{ name: "format", shape: { kind: "string" } }] }]
    },
    {
      tool: "render_chart",
      argumentShape: [{ kind: "object", fields: [{ name: "series", shape: { kind: "array", items: [{ kind: "number" }] } }] }]
    }
  ],
  tags: ["tools-export-records-render-chart", ACTION_LESSON_TAG]
};

describe("recallAgentLessons — round-trips lessons out of memory events", () => {
  it("reconstructs an ActionLesson written by actionLessonMemoryAppend", () => {
    const [got] = recallAgentLessons([lessonEvent(LESSON)]);
    expect(got).toBeDefined();
    expect(got).toEqual(LESSON);
  });

  it("skips non-lesson events and untagged/garbled ones (defensive)", () => {
    const noise = [
      { kind: "observe", content: { text: "hi" }, tags: [] } as unknown as MemoryEvent,
      { kind: "lesson", content: { data: { key: "x", commands: ["raw --secret value"] } }, tags: [ACTION_LESSON_TAG] } as unknown as MemoryEvent,
      { kind: "lesson", content: { data: { protocol: OMEGA_TRANSFERABLE_ACTION_LESSON_PROTOCOL, key: "wrong", steps: LESSON.steps } }, tags: [ACTION_LESSON_TAG] } as unknown as MemoryEvent,
      lessonEvent(LESSON)
    ];
    const lessons = recallAgentLessons(noise);
    expect(lessons).toHaveLength(1);
    expect(lessons[0]!.key).toBe(LESSON.key);
  });

  it("feeds straight into the cycle input (3 recurrences → a recallable, groupable set)", () => {
    const events = [lessonEvent(LESSON), lessonEvent(LESSON), lessonEvent(LESSON)];
    const lessons = recallAgentLessons(events);
    expect(lessons).toHaveLength(3);
    expect(new Set(lessons.map((l) => l.key)).size).toBe(1); // all share the key → groupable/forge-worthy
  });
});

// The line under the run input that says what is wrong with the text (or what will be sent) keeps its place under the
// JSON box, so typing there moves nothing; a form, folded or open, draws no empty line for it.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer } from "./Composer.js";

const props = { agent: "Nested", phase: { kind: "idle" as const }, onSend: () => undefined, onCancel: () => undefined, onContinue: () => undefined, busy: false, problem: undefined };
const markup = (schema: Record<string, unknown> | null, lastInput: unknown, entryId: string) =>
  renderToStaticMarkup(createElement(Composer, { ...props, entryId, schema, lastInput }));
const form = { type: "object", properties: { note: { type: "string" }, file: { type: "string" } }, required: ["note", "file"] };

describe("the status line under the run input", () => {
  it("keeps its place under the JSON box, empty or not", () => {
    expect(markup(null, undefined, "status-raw-first")).toContain('data-testid="input-status"');
    expect(markup(null, { topic: "refunds" }, "status-raw-last")).toContain('data-testid="input-status"');
  });

  it("is not drawn under a form folded after its turn", () => {
    const folded = markup(form, { note: "hello", file: "note.txt" }, "status-folded");
    expect(folded).toContain('data-testid="composer-summary"');
    expect(folded).not.toContain('data-testid="input-status"');
  });

  it("is not drawn under an open form with nothing to say", () => {
    const open = markup(form, undefined, "status-form");
    expect(open).toContain('data-mode="form"');
    expect(open).not.toContain('data-testid="input-status"');
  });
});

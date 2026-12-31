// A call that needed a yes and could not ask: which refusals are that, and what Chat says with the line to change.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { markupText } from "../testing/markup-text.js";
import { ASKING_APP_SNIPPET, CouldNotAsk, couldNotAsk, unaskedTools } from "./CouldNotAsk.js";

const REASON = "Tool approval is required, but no approval handler is configured.";
const text = (html: string) =>
  markupText(html)
    .replace(/&#x27;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/\s+/g, " ");

const refused = { approval: "rejected", reason: REASON };

describe("a call nobody could be asked about", () => {
  it("is known in Chat by core's refusal, and in a step by a call that did not run", () => {
    expect(couldNotAsk({ ok: false, error: REASON, result: refused })).toBe(true);
    expect(couldNotAsk({ status: "not-run", error: JSON.stringify(refused) })).toBe(true);
    expect(couldNotAsk({ status: "not-run", error: REASON })).toBe(true);
  });

  it("is never one that ran, whatever it gave back or failed with", () => {
    // A tool that read a log, one that gave back a record with that sentence, and one whose own service answered with it.
    for (const call of [
      { ok: true, error: null, result: `09:12 pay_back refused: ${REASON}` },
      { ok: true, error: null, result: REASON },
      { ok: true, error: null, result: { reason: REASON } },
      { ok: true, error: null, result: refused },
      { ok: false, error: `The other service answered: ${REASON}`, result: null },
      { ok: false, error: REASON, result: null },
      { ok: false, error: JSON.stringify(refused), result: null },
      { status: "succeeded", error: null, result: refused },
      { status: "failed", error: REASON },
      { status: "failed", error: JSON.stringify(refused) },
    ])
      expect([call, couldNotAsk(call)]).toEqual([call, false]);
  });

  it("is no call a person rejected, or one refused for another reason", () => {
    const no = "Not this one.";
    expect(
      couldNotAsk({ ok: false, error: no, result: { approval: "rejected", reason: no } }),
    ).toBe(false);
    expect(couldNotAsk({ status: "not-run", error: `${REASON} And more.` })).toBe(false);
    expect(couldNotAsk({ status: "not-run", error: "The call did not run." })).toBe(false);
    expect(couldNotAsk({ ok: false, error: REASON, result: Object.create(refused) })).toBe(false);
  });

  it("names each tool once", () => {
    const call = { ok: false, error: REASON, result: refused };
    expect(
      unaskedTools([
        { name: "pay_back", ...call },
        { name: "look_up", ok: true, error: null, result: { reason: REASON } },
        { name: "pay_back", ...call },
        { name: "send_mail", ...call },
      ]),
    ).toEqual(["pay_back", "send_mail"]);
  });

  it("says what happened and shows the line to copy", () => {
    const one = renderToStaticMarkup(<CouldNotAsk tools={["pay_back"]} />);
    expect(text(one)).toContain("Studio could not ask you about pay_back, so it did not run.");
    expect(text(one)).toContain(ASKING_APP_SNIPPET.replace(/\s+/g, " "));
    expect(one).toContain('data-testid="copy-asking-app"');
    expect(text(renderToStaticMarkup(<CouldNotAsk tools={["pay_back", "send_mail"]} />))).toContain(
      "about pay_back and send_mail, so they did not run.",
    );
  });
});

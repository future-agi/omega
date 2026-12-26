// A call that needed a yes and could not ask: which refusals are that, and what Chat says with the line to change.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ASKING_APP_SNIPPET, CouldNotAsk, couldNotAsk, unaskedTools } from "./CouldNotAsk.js";

const REASON = "Tool approval is required, but no approval handler is configured.";
const text = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ");

describe("a call nobody could be asked about", () => {
  it("is known by core's refusal, as text and as its record", () => {
    expect(couldNotAsk({ error: REASON })).toBe(true);
    expect(couldNotAsk({ error: JSON.stringify({ approval: "rejected", reason: REASON }) })).toBe(
      true,
    );
    expect(couldNotAsk({ error: null, result: { approval: "rejected", reason: REASON } })).toBe(
      true,
    );
  });

  it("is no call a person rejected, one that failed, or one that ran", () => {
    expect(
      couldNotAsk({ error: JSON.stringify({ approval: "rejected", reason: "Not this one." }) }),
    ).toBe(false);
    expect(couldNotAsk({ error: "The bank said no." })).toBe(false);
    expect(couldNotAsk({ error: null, result: { paid: 640 } })).toBe(false);
    expect(couldNotAsk({ result: Object.create({ reason: REASON }) })).toBe(false);
  });

  it("names each tool once", () => {
    expect(
      unaskedTools([
        { name: "pay_back", error: REASON },
        { name: "look_up", error: null },
        { name: "pay_back", error: REASON },
        { name: "send_mail", error: REASON },
      ]),
    ).toEqual(["pay_back", "send_mail"]);
  });

  it("says what happened and shows the line to copy", () => {
    const one = renderToStaticMarkup(<CouldNotAsk tools={["pay_back"]} />);
    expect(text(one)).toContain("Studio could not ask you about pay_back, so it did not run.");
    expect(text(one)).toContain(ASKING_APP_SNIPPET);
    expect(one).toContain('data-testid="copy-asking-app"');
    expect(text(renderToStaticMarkup(<CouldNotAsk tools={["pay_back", "send_mail"]} />))).toContain(
      "about pay_back and send_mail, so they did not run.",
    );
  });
});

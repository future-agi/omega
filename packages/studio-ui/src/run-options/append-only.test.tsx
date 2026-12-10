import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunOptionsSheet } from "./RunOptionsSheet.js";
import { DEFAULT_RUN_OPTIONS } from "./run-options.js";

describe("append-only run settings", () => {
  it("omits rollback, clears a previously selected rollback, and keeps interrupt", () => {
    const html = renderToStaticMarkup(<RunOptionsSheet {...{ appendOnly: true }}
      value={{ ...DEFAULT_RUN_OPTIONS, multitaskStrategy: "rollback" }} close={() => undefined} onDone={() => undefined} />);
    expect(html).not.toContain('value="rollback"');
    expect(html).not.toContain("Cancel and delete");
    expect(html).toContain("Cancel the running one");
    expect(html).toContain('value="" selected=""');
  });

  it("retains rollback for other entry kinds", () => {
    const html = renderToStaticMarkup(<RunOptionsSheet value={DEFAULT_RUN_OPTIONS} close={() => undefined} onDone={() => undefined} />);
    expect(html).toContain('value="rollback"');
    expect(html).toContain("Cancel and delete the running one");
  });
});

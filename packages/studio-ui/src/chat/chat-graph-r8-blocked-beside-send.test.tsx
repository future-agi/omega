// @vitest-environment jsdom
// Why Send is off is said beside Send, in the message box's own row, whether the caller's role refuses it or a run
// setting it needs is missing ("Fill in tier to run").
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";

describe("the reason Send is off in Chat", () => {
  it("sits in the message box's row with Send when a run setting is missing", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<Composer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={vi.fn()} blocked="Fill in tier to run" /> as ReactElement);
    const foot = host.querySelector('[data-part="foot"]');
    expect(foot?.querySelector('[data-testid="chat-send"]')).not.toBeNull();
    expect(foot?.querySelector('[data-testid="chat-blocked"]')?.textContent).toBe("Fill in tier to run");
  });
});

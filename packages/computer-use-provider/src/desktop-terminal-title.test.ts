import { describe, expect, it } from "vitest";

import { DEFAULT_COMPUTER_USE_APPS } from "./desktop.js";

describe("the default terminal app", () => {
  it("opens with a plain window title, not the container id or workspace", () => {
    expect(DEFAULT_COMPUTER_USE_APPS.terminal).toEqual(["xterm", "-T", "Terminal", "-geometry", "100x30", "-xrm", "XTerm*allowTitleOps: false"]);
  });
});

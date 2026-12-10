import { describe, expect, it } from "vitest";
import { runStoppedText } from "@omega/studio-protocol";
import { channelPlainText } from "./channel-run-control.js";

describe("run-control posts as plain text", () => {
  it("writes markup in a display or reason as entities so it cannot mention or link", () => {
    const text = runStoppedText({ display: "<!channel>" }, "see <https://evil.example|docs> & ping <@U123>");
    expect(channelPlainText(text)).toBe("Stopped by &lt;!channel&gt;: see &lt;https://evil.example|docs&gt; &amp; ping &lt;@U123&gt;");
    expect(channelPlainText("Resumed by ops.")).toBe("Resumed by ops.");
  });
});

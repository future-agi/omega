// A tool call in a Chat reply names its tool and how it went; its call id is internal and is never shown as text.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolCallRow } from "./ToolCallRow.js";

describe("a Chat tool call row", () => {
  it("shows the tool's name, never its call id", () => {
    const html = renderToStaticMarkup(
      <ToolCallRow call={{ id: "call_7f3a91", name: "lookup_order", arguments: '{"order_id":1042}', ok: true, result: "shipped", error: null } as never} />
    );
    expect(html).toContain("lookup_order");
    expect(html.replace(/<[^>]*>/g, " ")).not.toContain("call_7f3a91");
    expect(html).not.toContain("Call id");
  });
});

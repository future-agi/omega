// What an Omega agent asks to do, as the person who decides it reads it (Observed execution): the file, the lines that go
// and come, every other argument, and the exact request behind one press.
import { PendingRequests } from "@omega/studio-adapter-omega-agents/browser";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const request = (toolName: string, args: Record<string, unknown>, callId = "c1") => ({
  callId,
  toolName,
  arguments: args,
  reason: "Writing changes a workspace file",
});
const show = (...requests: ReturnType<typeof request>[]) =>
  renderToStaticMarkup(
    <PendingRequests input={{ sessionId: "omega-s1", agent: "main", requests }} />,
  );
const lines = (html: string, kind: string) =>
  [
    ...html.matchAll(
      new RegExp(`data-kind="${kind}"[^>]*><span>[^<]*</span><span>([^<]*)</span>`, "g"),
    ),
  ].map((found) => found[1]!.trim());

describe("a waiting request of an Omega agent", () => {
  it("shows a change line by line, with its file", () => {
    const html = show(
      request("workspace_edit", {
        path: "shop/prices.txt",
        oldText: "bread 3\nmilk 2\neggs 4",
        newText: "bread 3\nmilk 5\neggs 4",
      }),
    );
    expect(html).toContain("<h3>Change <code>shop/prices.txt</code></h3>");
    expect(lines(html, "removed")).toEqual(["milk 2"]);
    expect(lines(html, "added")).toEqual(["milk 5"]);
    expect(lines(html, "kept")).toEqual(["bread 3", "eggs 4"]);
    expect(html).toContain("Approve runs this call once, exactly as it stands here.");
    expect(html).toMatch(/<details><summary>The exact request<\/summary>/);
  });

  it("says that a write replaces the file, and lists the arguments it does not show", () => {
    const html = show(
      request("file_write", { path: "shop/prices.txt", content: "bread 3\n", overwrite: true }),
    );
    expect(html).toContain("<h3>Write <code>shop/prices.txt</code></h3>");
    expect(html).toContain(
      "If the file is there already, this replaces all of it. The request does not hold the old text.",
    );
    expect(lines(html, "added")).toEqual(["bread 3"]);
    expect(html).toMatch(/<dt><code>overwrite<\/code><\/dt><dd[^>]*><pre[^>]*>\s*true<\/pre>/);
  });

  it("shows another tool by its name and all of its arguments, and counts several calls", () => {
    const html = show(
      request("send_mail", { to: "lind@example.com", body: "Your order\u202E" }),
      request("memory_remember", { text: "Bergen" }, "c2"),
    );
    expect(html).toContain("<h3>1 of 2: Run <code>send_mail</code></h3>");
    expect(html).toContain("<h3>2 of 2: Run <code>memory_remember</code></h3>");
    expect(html).toContain("lind@example.com");
    expect(html).toContain("Your order\\u{202e}");
    expect(html).toContain(
      "Approve runs the calls that are checked, once, exactly as they stand here, and denies the others.",
    );
  });

  it("shows a request of another shape as it came", () => {
    const html = renderToStaticMarkup(
      <PendingRequests input={{ calls: [{ name: "issue_refund" }] }} />,
    );
    expect(html).toContain("issue_refund");
    expect(html).not.toContain("<details");
  });
});

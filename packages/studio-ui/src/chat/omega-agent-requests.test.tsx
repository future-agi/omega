// @vitest-environment jsdom
// What an Omega agent asks to do, as the person who decides it reads it (Observed execution): the file, the lines that go
// and come, every other argument with its type and its edge, and the exact request behind one press. What the page says is
// read back here and held against the request.
import { PendingRequests } from "@omega/studio-adapter-omega-agents/browser";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request = (toolName: string, args: Record<string, unknown>, callId = "c1") => ({
  callId,
  toolName,
  arguments: args,
  reason: "Writing changes a workspace file",
});
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const show = async (input: unknown) => {
  await act(async () => root.render(<PendingRequests input={input} />));
};
const ask = (...requests: object[]) => show({ sessionId: "omega-s1", agent: "main", requests });
const all = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const heads = () => [...host.querySelectorAll("h3")].map((head) => head.textContent);
const lines = (kind: string) =>
  [...host.querySelectorAll(`[data-kind="${kind}"]`)].map((line) =>
    line.lastElementChild!.textContent!.replace(/\n$/, ""),
  );
/** Each argument as it is named, typed and shown. */
const given = () =>
  [...host.querySelectorAll("dl > div")].map((item) => [
    item.querySelector("dt code")!.textContent,
    item.querySelector("dt .muted")!.textContent,
    [...item.querySelectorAll("dd pre > span")].map((line) =>
      line.lastElementChild!.textContent!.replace(/\n$/, ""),
    ),
  ]);
const boxes = () => all("unseen").map((box) => box.textContent);

describe("a waiting request of an Omega agent", () => {
  it("shows a change line by line, with its file", async () => {
    await ask(
      request("workspace_edit", {
        path: "shop/prices.txt",
        oldText: "bread 3\nmilk 2\neggs 4",
        newText: "bread 3\nmilk 5\neggs 4",
      }),
    );
    expect(heads()).toEqual(["Change shop/prices.txt"]);
    expect(lines("removed")).toEqual(["milk 2"]);
    expect(lines("added")).toEqual(["milk 5"]);
    expect(lines("kept")).toEqual(["bread 3", "eggs 4"]);
    expect(host.textContent).toContain("1 line in, 1 line out");
    expect(host.textContent).toContain("Approve runs this call once, exactly as it stands here.");
    expect(boxes()).toEqual([]);
  });

  it("shows both texts when only the line break at the end differs, and when only a line's own ending does", async () => {
    await ask(request("workspace_edit", { path: "a", oldText: "one\n", newText: "one" }));
    expect(lines("removed")).toEqual(["one"]);
    expect(lines("added")).toEqual(["oneno line break"]);
    await ask(request("workspace_edit", { path: "a", oldText: "one\nb", newText: "one\r\nb" }));
    expect(lines("removed")).toEqual(["one"]);
    expect(lines("added")).toEqual(["oneCR"]);
    expect(boxes()).toEqual(["CR"]);
  });

  it("says that a write replaces the file, and lists the arguments it does not show", async () => {
    await ask(
      request("file_write", { path: "shop/prices.txt", content: "bread 3\n", overwrite: true }),
    );
    expect(heads()).toEqual(["Write shop/prices.txt"]);
    expect(all("omega-agent-change-note")[0]!.textContent).toBe(
      "If the file is there already, this replaces all of it. The request does not hold the old text. The text ends with a line break.",
    );
    expect(lines("added")).toEqual(["bread 3"]);
    expect(given()).toEqual([["overwrite", "yes or no", ["true"]]]);
  });

  it("boxes what does not show in a name, so that two names that look the same do not read the same", async () => {
    await ask(
      request("file_write", { path: "out/my  file.txt ", content: "x" }),
      request("file_write", { path: "out/a\u3164b.txt\r", content: "x" }, "c2"),
    );
    expect(heads()).toEqual([
      "1 of 2: Write out/my␣␣file.txt␣",
      "2 of 2: Write out/aU+3164b.txtCR",
    ]);
    expect(boxes()).toEqual(["␣␣", "␣", "U+3164", "CR"]);
    expect(all("unseen")[2]!.getAttribute("aria-label")).toBe(
      "a character that does not show, U+3164",
    );
  });

  it("gives every argument its name, its type and an edge, and counts several calls", async () => {
    await ask(
      request("send_mail", {
        to: "lind@example.com",
        body: "Hello\nto\nall\n",
        draft: "true",
        copy: true,
      }),
      request("memory_remember", { none: "null", nil: null, empty: "", list: ["x\u202E"] }, "c2"),
      request("list_mail", {}, "c2"),
    );
    expect(heads()).toEqual([
      "1 of 3: Run send_mail",
      "2 of 3: Run memory_remember",
      "3 of 3: Run list_mail",
    ]);
    expect(given()).toEqual([
      ["to", "text", ["lind@example.com"]],
      ["body", "text of 3 lines, ends with a line break", ["Hello", "to", "all"]],
      ["draft", "text", ["true"]],
      ["copy", "yes or no", ["true"]],
      ["none", "text", ["null"]],
      ["nil", "no value", ["null"]],
      ["empty", "empty text", []],
      ["list", "list of 1", ["[", '  "x\\u202e"', "]"]],
    ]);
    expect(host.textContent).toContain("It has no arguments.");
    expect(host.textContent).toContain(
      "Approve runs the calls that are checked, once, exactly as they stand here, and denies the others.",
    );
  });

  it("says of a long text how much it is, and shows all of it on a press", async () => {
    const body = `${Array.from({ length: 300 }, (_, at) => `line ${at + 1}`).join("\n")}\nthe end`;
    await ask(
      request("send_mail", { body }),
      request("file_write", { path: "a", content: body }, "c2"),
    );
    expect(all("omega-agent-long").map((line) => line.firstChild!.textContent)).toEqual([
      "The box holds 301 lines. Scroll in it to see what does not fit. ",
      "The box holds 301 lines. Scroll in it to see what does not fit. ",
    ]);
    for (const id of ["omega-agent-value", "omega-agent-change"]) {
      const box = all(id)[0]!;
      expect(box.style.maxHeight).toBe("24em");
      expect(box.textContent).toContain("the end");
    }
    await act(async () => all("omega-agent-long")[0]!.querySelector("button")!.click());
    expect(all("omega-agent-value")[0]!.style.maxHeight).toBe("");
    expect(all("omega-agent-long")[0]!.textContent).toBe(
      "All 301 lines are shown. Make the box smaller",
    );
  });

  it("shows a question with the answers it takes, and a field of the call it has no place for", async () => {
    await ask({
      ...request("ask_color", {}),
      ask: { question: "Which color?", schema: { enum: ["red", "delete everything"] } },
      risk: "high",
    });
    const question = all("omega-agent-question")[0]!;
    expect(question.textContent).toContain("Which color?");
    expect(question.textContent).toContain('"delete everything"');
    expect(all("omega-agent-more")[0]!.textContent).toContain("risk");
    expect(given()).toEqual([["risk", "text", ["high"]]]);
  });

  it("holds the exact request, the same value when read as JSON, with nothing in it that does not show", async () => {
    const input = {
      sessionId: "omega-s1",
      agent: "main",
      requests: [request("send_mail", { "to\u200B": "a\u00A0b", body: "x\r\ny\u{E0100}" })],
    };
    await show(input);
    const exact = all("omega-agent-exact-request")[0]!.textContent!;
    expect(JSON.parse(exact)).toEqual(input);
    expect(exact).not.toMatch(/[^\n\x20-\x7e]/);
    expect(host.querySelector("details summary")!.textContent).toBe(
      "The exact request, with the ids of the session and its calls",
    );
  });

  it("shows a request of another shape as it came", async () => {
    await show({ calls: [{ name: "issue_refund" }] });
    expect(JSON.parse(host.textContent!)).toEqual({ calls: [{ name: "issue_refund" }] });
    expect(host.querySelector("details")).toBeNull();
  });
});

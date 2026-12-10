// A conversation's message follows the branch it shows, so until its chat is read a message is not sent (useChat refuses
// it: it would start a new branch). Send says so by being off while the conversation is read, instead of taking the click and
// dropping it; once the chat is read, Send is offered again.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => undefined }));
const here = path.dirname(fileURLToPath(import.meta.url));
const send = (html: string) => /<button type="submit"[^>]*>Send<\/button>/.exec(html)?.[0] ?? "";

describe("Send while the conversation is read", () => {
  it("is off while the chat is read, and on once it is", () => {
    const reading = renderToStaticMarkup(<Composer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={vi.fn()} reading /> as ReactElement);
    expect(send(reading)).toContain('disabled=""');
    const read = renderToStaticMarkup(<Composer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={vi.fn()} reading={false} /> as ReactElement);
    expect(send(read)).not.toBe("");
    expect(send(read)).not.toContain('disabled=""');
  });

  it("is told the chat is being read by the conversation view, on the condition the send waits on", () => {
    const view = readFileSync(path.join(here, "ChatView.tsx"), "utf8");
    expect(view).toMatch(/reading=\{threadId !== undefined && chat\.view === undefined\}/);
    expect(readFileSync(path.join(here, "useChat.ts"), "utf8")).toMatch(/threadId !== undefined && view === undefined \? Promise\.resolve\(false\)/);
  });
});

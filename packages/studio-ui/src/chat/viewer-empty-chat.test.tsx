// A caller whose list refuses sending (a viewer, or where no conversation is open a caller who may not start one) is never invited to write: Chat's empty conversation says what he can do
// (read the conversations and their runs) instead of "Say something to …", and the read-only message box takes focus
// (it stays readable and in the Tab order) without the active accent of a box that takes typing. A caller who may run keeps
// the invite and the accent. Deterministic server rendering and the stylesheet's text; not browser evidence.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";
import { Transcript } from "./Transcript.js";

const held = vi.hoisted(() => ({ may: undefined as string[] | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({ connection: { info: held.may === undefined ? undefined : { caller: { name: "Sam", kind: "user", may: held.may } } } }),
  useConnection: () => ({ connection: { info: held.may === undefined ? undefined : { caller: { name: "Sam", kind: "user", may: held.may } }, pageLink: (hash: string) => hash } })
}));

const noop = () => undefined;
// With no thread the send would start a conversation; an open (empty) thread's send only runs.
const transcript = (startsConversation = true) => renderToStaticMarkup(
  <Transcript messages={[]} navigation={[]} title="Assistant" loading={false} showTools={false} actions={false} onChoose={noop} onEdit={noop} onRetry={noop}
    startsConversation={startsConversation} />
);
const composer = (startsConversation: boolean) => renderToStaticMarkup(
  <Composer title="Assistant" answering={false} sending={false} problem={undefined} onSend={async () => false} onStop={noop} startsConversation={startsConversation} />
);
const empty = (html: string) => /data-testid="chat-empty">(.*?)<\/p>/.exec(html)?.[1]?.replace(/<[^>]+>/g, "");
const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

beforeEach(() => { held.may = undefined; });

describe("Chat's empty conversation for a caller who may not send", () => {
  it("a viewer is told what he can read, never invited to say something", () => {
    held.may = [];
    const line = empty(transcript());
    expect(line).toBe("You can read the conversations with Assistant and their runs.");
    expect(transcript()).not.toContain("Say something");
  });

  it("a caller who may run but not start conversations reads the same line where no conversation is open", () => {
    held.may = ["run"];
    expect(empty(transcript(true))).toBe("You can read the conversations with Assistant and their runs.");
  });

  it("a caller who may run but not start conversations is invited on an open empty conversation, whose send only runs", () => {
    held.may = ["run"];
    expect(empty(transcript(false))).toBe("Say something to Assistant.");
    held.may = [];
    expect(empty(transcript(false))).toBe("You can read the conversations with Assistant and their runs.");
  });

  it("a caller who may run and start conversations, or a page with no list, keeps the invite", () => {
    held.may = ["run", "threads:create"];
    expect(empty(transcript())).toBe("Say something to Assistant.");
    expect(empty(transcript(false))).toBe("Say something to Assistant.");
    held.may = undefined;
    expect(empty(transcript())).toBe("Say something to Assistant.");
  });
});

describe("Chat's read-only message box", () => {
  it("is marked refused on its form while it stays focusable, so its focus has no active accent", () => {
    held.may = [];
    const html = composer(true);
    expect(html).toMatch(/<form class="chat-composer"[^>]*data-refused="true"/);
    // Readable and in the Tab order: read-only, never disabled or out of the order.
    expect(html).toMatch(/<textarea[^>]*readonly=""[^>]*>/);
    expect(/<textarea[^>]*>/.exec(html)?.[0]).not.toMatch(/disabled|tabindex="-1"/);
    held.may = ["run", "threads:create"];
    expect(composer(true)).not.toMatch(/<form class="chat-composer"[^>]*data-refused/);
  });

  it("draws the refused box's focus in its resting border, not the accent of a box that takes typing", () => {
    const rule = /\.chat-composer\[data-refused="true"\]\s+:has\(>\s*\[data-part="field"\]\):focus-within\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule, "a focus rule for the refused box").not.toBe("");
    expect(rule).toMatch(/border-color:\s*var\(--border-strong\)/);
    expect(rule).toMatch(/box-shadow:\s*none/);
  });
});

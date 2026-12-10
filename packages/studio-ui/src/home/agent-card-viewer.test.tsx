// An agent card's ask box for a caller whose list refuses sending (a viewer): the box stays readable and focusable, but it
// invites no message ("Message …" / "Ask …"): its placeholder says what he can do instead (open the agent to read its
// conversations), and its focus draws no active accent ring. A caller who may send keeps the invite and the ring.
// Deterministic server rendering and the stylesheet's text; not browser evidence.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";

const held = vi.hoisted(() => ({ may: undefined as string[] | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const info = () => held.may === undefined ? undefined : { caller: { name: "Sam", kind: "user", may: held.may } };
  return { useOptionalConnection: () => ({ connection: { info: info() } }), useConnection: () => ({ connection: { info: info(), pageLink: (hash: string) => hash } }) };
});

const props: AgentCardProps = {
  entry: { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null } as AgentCardProps["entry"],
  shape: { kind: "text", chat: true } as AgentCardProps["shape"], purpose: undefined, examples: [], last: undefined, now: 0,
  sending: false, onAsk: vi.fn(), onOpen: vi.fn()
};
const box = (): string => {
  const html = renderToStaticMarkup(<AgentCard {...props} /> as ReactElement);
  return /<input[^>]*data-testid="ask-box"[^>]*>/.exec(html)?.[0] ?? "";
};
const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "home/home.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

beforeEach(() => { held.may = undefined; });

describe("an agent card's ask box for a caller who may not send", () => {
  it("a viewer's box says he can open the agent to read its conversations, never to message it", () => {
    held.may = [];
    const field = box();
    expect(field).toContain('placeholder="Open Support to read its conversations"');
    expect(field).not.toContain("Message Support");
    expect(field).toContain('readonly=""');
    expect(field).not.toMatch(/disabled|tabindex="-1"/);
  });

  it("a caller who may send keeps the invite", () => {
    held.may = ["run", "threads:create"];
    expect(box()).toContain('placeholder="Message Support…"');
  });

  it("the refused box's focus keeps its resting border and draws no accent ring", () => {
    const rule = /\.ask\[data-refused="true"\]:focus-within\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule, "a focus rule for the refused box").not.toBe("");
    expect(rule).toMatch(/border-color:\s*var\(--border-strong\)/);
    expect(rule).toMatch(/box-shadow:\s*none/);
  });
});

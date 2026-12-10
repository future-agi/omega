// Opening an agent or workflow from its Home card is obvious (STUDIO-10X §6.2): a card with an ask box shows Open at
// the end of its footer, its name reads as a link while pointed at or focused, and both open the workspace; the ask
// box keeps Enter, first focus and its send. Real hooks on the package's Node lifecycle host, as in
// AgentCard-draft.test.tsx: no DOM, so the name's link look is read from home.css in ux-home-card-styles.test.tsx.
import { Children, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { textInput, type AgentInput } from "./agent-input.js";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

// ActionHost expands function components, not forwardRef objects: render through the real forwardRef render function.
function RenderCard(props: AgentCardProps): ReactElement {
  return (AgentCard as unknown as { render(props: AgentCardProps, ref: null): ReactElement }).render(props, null);
}

type Node = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Node[] {
  const found: Node[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return;
    found.push(child, ...elements(child.props.children as ReactNode));
  });
  return found;
}
const words = (node: ReactNode): string => {
  const said: string[] = [];
  const visit = (child: ReactNode) => Children.forEach(child, (item) => {
    if (typeof item === "string" || typeof item === "number") said.push(String(item));
    else if (isValidElement<{ children?: ReactNode }>(item)) visit(item.props.children);
  });
  visit(node);
  return said.join(" ").replace(/\s+/g, " ").trim();
};
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

interface NameProps {
  readonly style?: CSSProperties;
  readonly title?: string;
  readonly className?: string;
  onClick(): void;
  readonly onMouseEnter?: unknown;
  readonly onMouseLeave?: unknown;
  readonly onFocus?: unknown;
  readonly onBlur?: unknown;
}

let props: AgentCardProps;
let host: ActionHost | undefined;
const mount = () => { host = new ActionHost(() => <RenderCard {...props} />); return host; };
const openButton = () => controls(host!.tree, "card-open");
const name = (): NameProps => {
  const found = controls(host!.tree, "entry-row");
  expect(found).toHaveLength(1);
  expect(found[0]!.type).toBe("button");
  return found[0]!.props as unknown as NameProps;
};
const staticCard = (overrides: Partial<AgentCardProps> = {}) => renderToStaticMarkup(<AgentCard {...props} {...overrides} />);

beforeEach(() => {
  props = {
    entry: { id: "support", label: "Support", kind: "workflow", source: { module: "omega.workflow.json", export: null }, runnable: true,
      loadError: null } as unknown as AgentCardProps["entry"],
    shape: { kind: "text" }, purpose: undefined, examples: [], last: undefined, now: 0,
    sending: false, onAsk: vi.fn(), onOpen: vi.fn()
  };
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("opening a workflow from its Home card", () => {
  it("the card shows a visible Open action that opens the workspace", () => {
    mount();
    const open = openButton();
    expect(open).toHaveLength(1);
    // A button that says Open, in the card's quiet secondary look (as a form card's Run), named for its agent.
    expect(open[0]!.type).toBe("button");
    expect(open[0]!.props).toMatchObject({ type: "button", className: "button", "data-variant": "secondary", "aria-label": "Open Support" });
    expect(words(open[0])).toBe("Open");
    expect(open[0]!.props.disabled).toBeUndefined();
    click(host!, "card-open");
    expect(props.onOpen).toHaveBeenCalledTimes(1);
    expect(props.onAsk).not.toHaveBeenCalled();

    // It sits after the footer's words; the footer itself still says only its last run.
    expect(words(controls(host!.tree, "agent-foot")[0])).toBe("Never run");
    expect(text(staticCard())).toBe("Support Workflow Ask Support Never run Open");
    expect(text(staticCard({ shape: { kind: "text", chat: true } }))).toBe("Support Workflow Message Support Never run Open");

    // A form card's Run already opens the workspace, so it gets no second button; with omega dev away, no action at all.
    for (const shape of [{ kind: "structured", fields: ["order_id"] }, { kind: "free" }] as const) {
      const html = staticCard({ shape });
      expect(html).not.toContain('data-testid="card-open"');
      expect(html.match(/data-testid="card-run"/g)).toHaveLength(1);
    }
    const away = staticCard({ live: false });
    expect(away).not.toContain('data-testid="card-open"');
    expect(away).not.toMatch(/<(button|input|select|textarea|a)\b/);
    expect(text(away)).toBe("Support Workflow Never run");

    // Still there and usable while a send from this card is on its way.
    props = { ...props, sending: true };
    host!.render();
    expect(openButton()).toHaveLength(1);
    expect(openButton()[0]!.props.disabled).toBeUndefined();
    click(host!, "card-open");
    expect(props.onOpen).toHaveBeenCalledTimes(2);
    expect(props.onAsk).not.toHaveBeenCalled();
  });

  it("the name reads as a link on hover and focus", () => {
    mount();
    // At rest the name is the card's heading: no accent, no underline.
    expect(name().style).toBeUndefined();
    expect(name().title).toBe("Open Support");
    expect(staticCard()).not.toContain("underline");

    // Pointed at with a mouse or focused from the keyboard it reads as a link: home.css's `button.agent-name:hover` (where
    // the pointer can hover) and `:focus-visible` rules, colour and line only (ux-home-card-styles.test.tsx). The card
    // keeps no pointer or focus state for it, so nothing stays behind after a tap.
    expect(name().className).toBe("agent-name");
    for (const handler of ["onMouseEnter", "onMouseLeave", "onFocus", "onBlur"] as const) expect(name()[handler]).toBeUndefined();
    host!.render();
    expect(name().style).toBeUndefined();
    name().onClick();
    expect(props.onOpen).toHaveBeenCalledTimes(1);
    expect(props.onAsk).not.toHaveBeenCalled();
  });

  it("the ask box still sends", () => {
    props = { ...props, examples: ["Where is my parcel A-1001?"] };
    mount();
    // The ask box keeps the card's Enter and Home's first focus; Open is never the card's primary.
    const primary = elements(host!.tree).filter((node) => node.props["data-card-primary"] === true);
    expect(primary.map((node) => node.props["data-testid"])).toEqual(["ask-box"]);
    expect(openButton()[0]!.props).not.toHaveProperty("data-card-primary");
    // Open is outside the ask box's form, so Enter in the box submits it and never presses Open.
    const form = elements(host!.tree).find((node) => node.type === "form")!;
    expect(form).toBeDefined();
    expect(controls(form.props.children as ReactNode, "card-open")).toEqual([]);
    expect(controls(form.props.children as ReactNode, "ask-box")).toHaveLength(1);

    change(host!, "ask-box", "  Track order A-1001  ");
    const preventDefault = vi.fn();
    const submit = elements(host!.tree).find((node) => node.type === "form")!.props.onSubmit as (event: { preventDefault(): void }) => void;
    submit({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    const shape = props.shape as Extract<AgentInput, { kind: "text" }>;
    expect(props.onAsk).toHaveBeenCalledTimes(1);
    expect(props.onAsk).toHaveBeenCalledWith(textInput(shape, "Track order A-1001"), "Track order A-1001");
    expect(props.onOpen).not.toHaveBeenCalled();

    // An example chip still sends its whole text too.
    click(host!, "example-chip");
    expect(props.onAsk).toHaveBeenCalledTimes(2);
    expect(props.onAsk).toHaveBeenLastCalledWith(textInput(shape, "Where is my parcel A-1001?"), "Where is my parcel A-1001?");
    expect(props.onOpen).not.toHaveBeenCalled();
  });
});

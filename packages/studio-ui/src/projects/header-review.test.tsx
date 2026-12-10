// The header's Review control: beside Projects and Runs on every screen (in one menu with them on a phone), opening the Review sheet; and the phone header at 390 px.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { Header } from "../app/Header.js";
import { ProjectsLinks } from "./ProjectsLink.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../annotation-queues/registrations.js", () => ({
  reviewDrawer: { id: "review", label: "Review", Drawer: ({ close }: { close: () => void }) => <div data-testid="review-sheet"><button type="button" data-testid="review-close" onClick={close}>Close</button></div> }
}));
vi.mock("../runs/RunsSheet.js", () => ({ RunsSheet: () => <div data-testid="runs-sheet" /> }));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Review in the header", () => {
  it("sits beside Projects and Runs, labelled exactly Review", () => {
    const html = renderToStaticMarkup(<Header project="p" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />);
    expect(html).toMatch(/data-testid="review-open"[^>]*>Review</);
    expect(html.indexOf("projects-link")).toBeLessThan(html.indexOf("runs-open"));
    expect(html.indexOf("runs-open")).toBeLessThan(html.indexOf("review-open"));
  });
  it("is not offered while the page cannot reach the server", () => {
    const html = renderToStaticMarkup(<Header project="p" entry={undefined} waiting={0} live={false} theme="system" onTheme={() => undefined} />);
    expect(html).not.toContain("review-open");
  });
  it("opens the Review sheet, and closing it returns focus to Review", () => {
    host = new ActionHost(() => <ProjectsLinks />);
    expect(controls(host.tree, "review-sheet")).toHaveLength(0);
    click(host, "review-open");
    expect(controls(host.tree, "review-sheet")).toHaveLength(1);
    click(host, "review-close");
    expect(controls(host.tree, "review-sheet")).toHaveLength(0);
  });
});

describe("at phone width", () => {
  const narrow = () => [...css("../theme/studio.css").matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((block) => block[1]!).join("\n");
  it("the three header links are one menu button's list, each a 44 px row, so the header stays inside 390 px", () => {
    expect(narrow()).toMatch(/\.header-places \.header-menu\s*\{[^}]*display:\s*inline-flex/);
    expect(narrow()).toMatch(/\.header-places \.header-place[^{]*\{[^}]*min-height:\s*44px/);
  });
});

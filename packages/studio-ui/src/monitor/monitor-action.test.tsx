// The header's Monitor button: there only when the server says it answers run analytics (absent otherwise, never
// greyed), one button named Monitor that opens the sheet and closes it again, and an icon with the same name on a
// phone. Its module is in the page's first load, so it reaches the sheet only through the lazy chunk: the sheet, its
// charts, table and model stay out of that load.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { MonitorAction } from "./MonitorAction.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: state.info }, gate: { kind: "ready" }, epoch: 1 }) }));
vi.mock("./monitor-chunk.js", () => ({
  MonitorSheet: ({ close, narrow }: { close: () => void; narrow?: boolean }) => <div data-testid="sheet-stub" data-narrow={narrow} onClick={close} />
}));

const state: { info: { capabilities: readonly string[] } | undefined; narrow: boolean } = { info: undefined, narrow: false };
const source = readFileSync(new URL("./MonitorAction.tsx", import.meta.url), "utf8");
const chunk = readFileSync(new URL("./monitor-chunk.ts", import.meta.url), "utf8");
const render = () => renderToStaticMarkup(<MonitorAction />);

// The page's width as the browser would answer "(max-width: 599px)"; Node has no window of its own.
const media = { get matches() { return state.narrow; }, addEventListener() {}, removeEventListener() {} };

beforeEach(() => { state.info = undefined; state.narrow = false; });
beforeAll(() => { vi.stubGlobal("window", { matchMedia: (query: string) => (query === "(max-width: 599px)" ? media : undefined) }); });
afterAll(() => { vi.unstubAllGlobals(); });

describe("the header's Monitor button", () => {
  it("is absent when the server has not answered, or does not list run analytics", () => {
    expect(render()).toBe("");
    state.info = { capabilities: ["deploy", "try-call"] };
    expect(render()).toBe("");
  });

  it("is one secondary button named Monitor when the server lists run analytics", () => {
    state.info = { capabilities: ["deploy", "run-analytics"] };
    const html = render();
    const buttons = html.match(/<button[^>]*>.*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatch(/data-testid="monitor-open"/);
    expect(buttons[0]).toMatch(/class="button header-monitor"/);
    expect(buttons[0]).toMatch(/data-variant="secondary"/);
    expect(buttons[0]).toMatch(/type="button"/);
    expect(buttons[0]!.replace(/<[^>]*>/g, "")).toBe("Monitor");
  });

  it("shows the chart icon beside a visible Monitor label on a phone", () => {
    state.info = { capabilities: ["run-analytics"] };
    state.narrow = true;
    const html = render();
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(html.replace(/<[^>]*>/g, "")).toBe("Monitor");
  });

  it("opens the sheet when pressed and closes it when the sheet says so", async () => {
    state.info = { capabilities: ["run-analytics"] };
    const host = new ActionHost(() => <MonitorAction />);
    await host.settle();
    expect(controls(host.tree, "sheet-stub")).toHaveLength(0);
    click(host, "monitor-open");
    expect(controls(host.tree, "sheet-stub")).toHaveLength(1);
    expect(controls(host.tree, "monitor-open")).toHaveLength(1);
    click(host, "sheet-stub");
    expect(controls(host.tree, "sheet-stub")).toHaveLength(0);
    host.unmount();
  });

  it("tells the sheet whether the page is phone-width", async () => {
    state.info = { capabilities: ["run-analytics"] };
    state.narrow = true;
    const host = new ActionHost(() => <MonitorAction />);
    await host.settle();
    click(host, "monitor-open");
    expect((controls(host.tree, "sheet-stub")[0]!.props as { "data-narrow"?: boolean })["data-narrow"]).toBe(true);
    host.unmount();
  });
});

describe("the Monitor button's place in the page's first load", () => {
  const imports = (text: string) => [...text.matchAll(/(?:^|\n)\s*import\b[^;]*?from\s+"([^"]+)"/g), ...text.matchAll(/import\(\s*"([^"]+)"\s*\)/g)]
    .map((match) => match[1]!);

  it("reaches the sheet only through the lazy chunk", () => {
    const from = imports(source);
    expect(from).toContain("./monitor-chunk.js");
    for (const path of from) expect(path).toMatch(/^(react|\.\.\/app\/header-actions\.js|\.\.\/connection\/ConnectionProvider\.js|\.\.\/icons\/icons\.js|\.\/monitor-chunk\.js)$/);
    expect(source).not.toMatch(/MonitorSheet\.js|LineChart|BreakdownTable|MonitorControls|monitor-model|useRunAnalytics/);
  });

  it("loads the sheet as a separate chunk, with nothing else statically imported from the monitor", () => {
    expect(chunk).toMatch(/importChunk\(retry, "monitorsheet", \(\) => import\("\.\/MonitorSheet\.js"\)\)/);
    expect(chunk, "not asked for before Monitor opens").toMatch(/whenShown: true/);
    for (const path of imports(chunk).filter((path) => path !== "./MonitorSheet.js")) expect(path).toMatch(/^(react|\.\.\/app\/(lazy-chunk|chunk-frame)\.js)$/);
  });

  it("asks for the page's width in the button only, so the sheet takes it as a prop and never imports the button", () => {
    const sheet = readFileSync(new URL("./MonitorSheet.tsx", import.meta.url), "utf8");
    expect(sheet).not.toMatch(/matchMedia/);
    expect(imports(sheet)).not.toContain("./MonitorAction.js");
  });

  it("stays small", () => {
    expect(source.trimEnd().split("\n").length).toBeLessThanOrEqual(40);
  });
});

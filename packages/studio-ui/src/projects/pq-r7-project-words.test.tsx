// The Projects page says where the Project control is, shows a name problem once, offers a run into a new project, and the phone's
// Now at strip reads the run's own status, the word the run bar shows.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { NowAtStrip } from "../app/now-at.js";
import { readKeptProject } from "./project-choice-store.js";
import { JOIN_EMPTY_WORDS, JOIN_WORDS } from "./project-words.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
const store = new Map<string, string>();
const count = (text: string, part: string) => text.split(part).length - 1;
async function mount() { host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />); await host.settle(); }
async function submit() {
  const form = controls(host!.tree, "project-form")[0] as unknown as { props: { onSubmit(event: { preventDefault(): void }): void } };
  form.props.onSubmit({ preventDefault: () => undefined });
  host!.render(); await host!.settle();
}
beforeEach(() => {
  fresh(); store.clear();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null
  } });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the Projects page words and states", () => {
  it("says where the Project control is: the toolbar above a chat, or next to Run", () => {
    for (const words of [JOIN_WORDS, JOIN_EMPTY_WORDS]) {
      expect(words).not.toContain("beside the message box");
      expect(words).toContain("toolbar above the conversation");
      expect(words).toContain("next to Run");
    }
  });

  it("shows a bad name's problem once, under the field, and not again above the buttons", async () => {
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "#bad name!");
    await submit();
    expect(count(html(), "A name starts with a letter or digit"), "one copy of the rule on screen").toBe(1);
    expect(controls(host!.tree, "project-name-problem")).toHaveLength(1);
    expect(controls(host!.tree, "project-form-problem")).toHaveLength(0);
  });

  it("shows a taken name's problem once, under the field", async () => {
    fixture.projects = [project("proj_1", "Support QA")];
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "Support QA");
    await submit();
    expect(count(html(), "already exists")).toBe(1);
    expect(controls(host!.tree, "project-name-problem")).toHaveLength(1);
    expect(controls(host!.tree, "project-form-problem")).toHaveLength(0);
  });

  it("offers Start a run in this project after creating one, and chooses it for the next run", async () => {
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "Support QA");
    await submit();
    const start = controls(host!.tree, "project-start-run");
    expect(start).toHaveLength(1);
    expect(html()).toContain("Start a run in this project");
    expect((start[0]!.props as { href?: string }).href).toBe("#/");
    click(host!, "project-start-run");
    expect(readKeptProject("support-agent"), "an agent opened next has the project chosen").toBe("Support QA");
  });

  it("the Now at strip says the run's own status, so it matches the run bar", () => {
    const strip = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "final", name: "Final", status: "done" }} run={{ status: "running", view: undefined }} open={() => undefined} />);
    expect(strip).toContain("Running");
    expect(strip).not.toContain(">Done<");
  });
});

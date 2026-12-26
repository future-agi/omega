// "No tracing projects yet: create one" beside the chat's project choice is a link to the Projects page for a caller who may create projects. For a
// caller whose list refuses creating projects it is not a live link: the words say there are none, and the reason sits on its own
// line in the one refused style (caller-may.ts, RefusedNote).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ChatProject } from "./ChatProject.js";
import { ProjectChoice } from "./ProjectChoice.js";
import { fakeConnection, fixture, fresh, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
let may: string[] = [];
beforeEach(() => {
  fresh(); fixture.projects = [];
  vi.spyOn(fakeConnection, "info", "get").mockImplementation(() => ({ store: { deletesRuns: true }, caller: { may } }) as never);
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });
const turns = async () => { for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };

describe("no projects yet, for a caller who may not create one", () => {
  // A workflow page's choice beside Run stays one control: the empty Projects page says how to make a project.
  it("a run's project choice is only the choice, whatever the caller may do", async () => {
    for (may of [[], ["projects:create"]]) {
      host = new ActionHost(() => <ProjectChoice value="" onChange={vi.fn()} />);
      await turns();
      const html = renderToStaticMarkup(host.tree);
      expect(html).toContain('title="No tracing projects yet. The Projects page makes one."');
      expect(html).not.toMatch(/<a |refused-note/);
      host.unmount(); host = undefined;
    }
  });

  for (const [name, render, testId] of [
    ["the chat bar's project choice", () => <ChatProject value="" onChange={vi.fn()} />, "chat-project-create"]
  ] as const) {
    it(`${name} says so with the reason instead of a live create link`, async () => {
      may = [];
      host = new ActionHost(render);
      await turns();
      expect(controls(host.tree, testId), "no live create link").toHaveLength(0);
      const html = renderToStaticMarkup(host.tree);
      expect(html).toContain("No tracing projects yet");
      expect(html).not.toContain('href="#/projects"');
      expect(html).toMatch(new RegExp(`class="quiet refused-note"[^>]*>${CALLER_REFUSED_REASON["projects:create"].replace("'", "(?:'|&#x27;)")}<`));
    });

    it(`${name} keeps the create link for a caller who may create projects`, async () => {
      may = ["projects:create"];
      host = new ActionHost(render);
      await turns();
      expect(controls(host.tree, testId)).toHaveLength(1);
      expect(renderToStaticMarkup(host.tree)).not.toContain("refused-note");
    });
  }
});

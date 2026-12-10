// A project with no runs says so and offers the next action: a link to the agents, where a run is sent into the project. Deterministic
// component render against a fake Studio server; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
beforeEach(() => fresh());
afterEach(() => { host?.unmount(); host = undefined; });

describe("a project with no runs", () => {
  it("says so and offers a link to the agents to send a run from", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain("No runs in this project yet");
    const section = /<section[^>]*aria-labelledby="project-runs-title">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? "";
    const actions = [...section.matchAll(/<a [^>]*href="(#\/[^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => ({ href: match[1], text: match[2] }));
    expect(actions.length, "a link beside the empty words").toBeGreaterThan(0);
    expect(actions.some((action) => /^#\/(e\/|agents|$)/.test(action.href ?? "")), `links found: ${JSON.stringify(actions)}`).toBe(true);
  });
});

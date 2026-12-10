// A project's runs list names the assistant each run ran with, read from the run itself.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "./ProjectScreen.js";
import { fixture, fresh, project, runItem, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map<string, string | null>() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
beforeEach(() => { fresh(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("project page assistant", () => {
  it("shows the assistant on each run: the preset's name and version, or the graph's own assistant", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    fixture.runs = [
      runItem("run_a", "succeeded", "proj_1", { preset: { id: "p1", name: "Ada", version: 2 } } as object),
      runItem("run_b", "succeeded", "proj_1")
    ];
    host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />);
    for (let i = 0; i < 10; i++) await host.settle();
    const text = [...renderToStaticMarkup(host.tree).matchAll(/data-testid="project-run-assistant"[^>]*>([^<]*)</g)].map((m) => m[1]?.replace(/&#x27;/g, "'"));
    expect(text).toEqual(["Agent: Ada (v2)", "Agent: support-agent's own agent"]);
  });
});

// The chat bar's project choice has a visible label, and its options are plain names.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ChatProject } from "./ChatProject.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
beforeEach(() => { fresh(); fixture.projects = [project("proj_1", "Checkout QA")]; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("ChatProject", () => {
  it("has a visible Next runs go to label tied to the select, and plain option names", async () => {
    host = new ActionHost(() => <ChatProject value="" onChange={vi.fn()} />);
    for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
    expect(controls(host.tree, "chat-project")).toHaveLength(1);
    const html = renderToStaticMarkup(host.tree);
    expect(html).toMatch(/<label class="preset-label" for="chat-project">Next runs go to<\/label>/);
    expect(html).toContain(">Checkout QA</option>");
    expect(html).not.toContain("Project: ");
  });

  const turns = async () => { for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };

  it("does not offer to create a project while the list is being read", async () => {
    fixture.projects = [];
    let release: () => void = () => undefined;
    fixture.hold = new Promise<void>((resolve) => { release = resolve; });
    host = new ActionHost(() => <ChatProject value="" onChange={vi.fn()} />);
    await turns();
    expect(controls(host.tree, "chat-project-create")).toHaveLength(0);
    release();
    await turns();
    expect(controls(host.tree, "chat-project-create")).toHaveLength(1);
  });

  it("does not say there are no projects when the list could not be read", async () => {
    fixture.failures.set("GET /studio/v1/projects", { status: 500, code: "internal", message: "Projects are unavailable" });
    host = new ActionHost(() => <ChatProject value="" onChange={vi.fn()} />);
    await turns();
    expect(controls(host.tree, "chat-project-create")).toHaveLength(0);
    expect(renderToStaticMarkup(host.tree)).not.toContain("No projects yet");
  });

  it("offers to create one when the read finds no projects", async () => {
    fixture.projects = [];
    host = new ActionHost(() => <ChatProject value="" onChange={vi.fn()} />);
    await turns();
    expect(controls(host.tree, "chat-project-create")).toHaveLength(1);
  });
});

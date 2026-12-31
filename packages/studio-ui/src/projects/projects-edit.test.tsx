// Create, rename and delete on the Projects page: the server's refusals in words, and a confirm that says what a delete keeps.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { fixture, fresh, project, useFakeConnection } from "./projects.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
async function mount() {
  host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
/** Sends the form the way pressing Enter or the submit button does. */
async function submit(testId: string) {
  const form = controls(host!.tree, testId)[0] as unknown as { props: { onSubmit?: (event: { preventDefault(): void }) => void } };
  if (form?.props.onSubmit === undefined) throw new Error(`Missing form ${testId}`);
  form.props.onSubmit({ preventDefault: () => undefined });
  host!.render(); await host!.settle();
}
const writes = (method: string) => fixture.calls.filter((call) => call.method === method && call.url.pathname.startsWith("/studio/v1/projects"));
beforeEach(() => { fresh(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("create a project", () => {
  it("New project opens a form; saving creates the project and lists it", async () => {
    await mount();
    expect(controls(host!.tree, "project-form")).toHaveLength(0);
    click(host!, "project-new");
    expect(controls(host!.tree, "project-form")).toHaveLength(1);
    change(host!, "project-name", "Support triage");
    change(host!, "project-description", "Tickets from the help desk");
    await submit("project-form");
    expect(writes("POST")).toHaveLength(1);
    expect(writes("POST")[0]!.body).toEqual({ name: "Support triage", description: "Tickets from the help desk" });
    expect(controls(host!.tree, "project-form")).toHaveLength(0);
    expect(controls(host!.tree, "project-row")).toHaveLength(1);
    expect(html()).toContain("Support triage");
    expect(html()).toContain("Created the project Support triage");
  });

  it("leaves the description out when it is blank", async () => {
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "Evals");
    await submit("project-form");
    expect(writes("POST")[0]!.body).toEqual({ name: "Evals" });
  });

  it("refuses a bad name in words before asking the server", async () => {
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "  ");
    await submit("project-form");
    expect(writes("POST")).toHaveLength(0);
    expect(html()).toContain("Give the project a name.");
    change(host!, "project-name", "-starts with a dash");
    await submit("project-form");
    expect(writes("POST")).toHaveLength(0);
    expect(html()).toContain("A name starts with a letter or digit");
  });

  it("shows the server's duplicate-name answer in words and keeps the form", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    await mount();
    click(host!, "project-new");
    change(host!, "project-name", "Support triage");
    await submit("project-form");
    expect(controls(host!.tree, "project-form")).toHaveLength(1);
    expect(controls(host!.tree, "project-name-problem"), "a taken name shows under the name field").toHaveLength(1);
    expect(html()).toContain("A tracing project named Support triage already exists.");
    expect(controls(host!.tree, "project-row")).toHaveLength(1);
  });

  it("says why when the server needs a signed-in caller", async () => {
    await mount();
    fixture.failures.set("POST /studio/v1/projects", { status: 403, code: "actor_required", message: "Tracing project writes on omega serve need a signed-in caller this server can name. This request has none." });
    click(host!, "project-new");
    change(host!, "project-name", "Evals");
    await submit("project-form");
    expect(html()).toContain("need a signed-in caller");
  });

  it("Cancel closes the form without writing", async () => {
    await mount();
    click(host!, "project-new");
    click(host!, "project-cancel");
    expect(controls(host!.tree, "project-form")).toHaveLength(0);
    expect(writes("POST")).toHaveLength(0);
  });
});

describe("rename a project", () => {
  it("opens the form with the name, sends only what changed, and shows the new name", async () => {
    fixture.projects = [project("proj_1", "Support triage", { description: "Help desk" })];
    await mount();
    click(host!, "project-rename");
    expect(controls(host!.tree, "project-name")[0]!.props.value).toBe("Support triage");
    change(host!, "project-name", "Support desk");
    await submit("project-form");
    expect(writes("PATCH")).toHaveLength(1);
    expect(writes("PATCH")[0]!.url.pathname).toBe("/studio/v1/projects/proj_1");
    expect(writes("PATCH")[0]!.body).toEqual({ name: "Support desk" });
    expect(controls(host!.tree, "project-form")).toHaveLength(0);
    expect(html()).toContain("Support desk");
    expect(html()).not.toContain("Support triage");
  });

  it("clears the description with null", async () => {
    fixture.projects = [project("proj_1", "Support triage", { description: "Help desk" })];
    await mount();
    click(host!, "project-rename");
    change(host!, "project-description", "");
    await submit("project-form");
    expect(writes("PATCH")[0]!.body).toEqual({ description: null });
  });

  it("keeps the form and says so when the new name is taken", async () => {
    fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Evals")];
    await mount();
    click(host!, "project-rename", 1);
    change(host!, "project-name", "Support triage");
    await submit("project-form");
    expect(controls(host!.tree, "project-form")).toHaveLength(1);
    expect(html()).toContain("A tracing project named Support triage already exists.");
  });
});

describe("delete a project", () => {
  it("asks first, saying the runs stay marked with the deleted project, and deletes nothing until confirmed", async () => {
    fixture.projects = [project("proj_1", "Support triage", { runCount: 3 })];
    await mount();
    click(host!, "project-delete");
    expect(controls(host!.tree, "project-delete-confirm")).toHaveLength(1);
    expect(html()).toContain("Delete Support triage?");
    expect(html()).toContain("Its 3 runs are kept and show &quot;Was in Support triage (deleted)&quot; for 10 minutes, in which you can undo it; after that they have no project.");
    expect(writes("DELETE")).toHaveLength(0);
    click(host!, "project-delete-keep");
    expect(controls(host!.tree, "project-delete-confirm")).toHaveLength(0);
    expect(writes("DELETE")).toHaveLength(0);
    expect(controls(host!.tree, "project-row")).toHaveLength(1);
  });

  it("deletes on confirm and says it did", async () => {
    fixture.projects = [project("proj_1", "Support triage"), project("proj_2", "Evals")];
    await mount();
    click(host!, "project-delete");
    click(host!, "project-delete-yes");
    await host!.settle();
    expect(writes("DELETE")).toHaveLength(1);
    expect(writes("DELETE")[0]!.url.pathname).toBe("/studio/v1/projects/proj_1");
    expect(controls(host!.tree, "project-row")).toHaveLength(1);
    expect(html()).toContain("Deleted the project Support triage");
  });

  it("says in words when the delete fails and keeps the project", async () => {
    fixture.projects = [project("proj_1", "Support triage")];
    await mount();
    fixture.failures.set("DELETE /studio/v1/projects/proj_1", { status: 403, code: "actor_required", message: "no signed-in caller" });
    click(host!, "project-delete");
    click(host!, "project-delete-yes");
    await host!.settle();
    // A refusal (403) is said in the one refusal wording; with no list from the server, as the server's refusal with its reason.
    expect(html()).toContain("The server refused this: No signed-in caller.");
    expect(controls(host!.tree, "project-row")).toHaveLength(1);
  });
});

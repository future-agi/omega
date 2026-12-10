// The chat bar's project choice says it is where the next runs go ("Next runs go to"), so it reads apart from the "Recorded in" line of
// the reply on screen, which names that run's own project.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "./actions.test-helpers.js";
import { fixture, fresh, project, useFakeConnection } from "../projects/projects.test-helpers.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => useFakeConnection() }));

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let host: ActionHost | undefined;
beforeEach(() => { fresh(); fixture.projects = [project("proj_1", "Checkout QA")]; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("the chat bar's project choice", () => {
  it("is labelled Next runs go to, and the reply on screen says Recorded in beside Ran with", async () => {
    const { ChatProject } = await import("../projects/ChatProject.js");
    host = new ActionHost(() => <ChatProject value="Checkout QA" onChange={vi.fn()} />);
    for (let turn = 0; turn < 4; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
    const html = renderToStaticMarkup(host.tree);
    expect(html).toMatch(/<label class="preset-label" for="chat-project">Next runs go to<\/label>/);
    expect(html).toContain(">No project</option>");
    const chat = readFileSync(path.join(src, "chat/ChatView.tsx"), "utf8");
    expect(chat).toMatch(/\{shownLeaf != null && (!phone && )?<LazyRunProjectLink runId=\{shownLeaf\} label="Recorded in" \/>\}/);
  });
});

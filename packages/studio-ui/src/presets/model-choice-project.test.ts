// @vitest-environment jsdom
// A model chosen for an agent holds in the project it was chosen in: the next project on the same address starts without it, because it can be a
// paid one and its agent can have the same name. Each "page" is this module read anew, over what the browser keeps.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";

const MODEL = "openai:gpt-6-luna",
  AGENT = "agent";
const info = (name: string, location: string | null): StudioInfo =>
  ({ project: { name }, store: { kind: "sqlite", location } }) as unknown as StudioInfo;
const send = async (_method: string, path: string): Promise<unknown> =>
  path.startsWith("/studio/v1/models")
    ? { models: [{ id: "echo", available: true }] }
    : {
        providers: [
          {
            id: "openai",
            name: "OpenAI",
            ready: true,
            source: "environment",
            variables: [{ name: "OPENAI_API_KEY", set: true }],
          },
        ],
      };
const api = { send } as never;
/** The page opened, or read again: it shows the project that `answer` names. */
async function page(answer: StudioInfo) {
  vi.resetModules();
  const scope = await import("../connection/project-scope.js"),
    choice = await import("./useModelChoice.js");
  const connection = { call: async (ask: (api: never) => Promise<unknown>) => ask(api) } as never;
  scope.setActiveProject(answer, true);
  /** A view of the agent that has read its models, after `act` on its choice; what it has chosen then. */
  const probe = async (
    step: (pick: (id: string | undefined) => void) => void,
  ): Promise<string | undefined> => {
    const { act, createElement } = await import("react"),
      { createRoot } = await import("react-dom/client");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let shown!: ReturnType<typeof choice.useModelChoice>;
    const Probe = () => {
      shown = choice.useModelChoice(AGENT);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe)));
    act(() => step(shown.choose));
    await act(async () => {
      await choice.readModels(connection, AGENT);
    });
    const { chosen } = shown;
    act(() => root.unmount());
    return chosen;
  };
  return {
    answer: (next: StudioInfo, again = true) => scope.setActiveProject(next, again),
    /** What a first message is sent with. */
    first: () => choice.switchedModelOf(api, AGENT),
    /** As the sheet does: the choice, then the list read again. */
    choose: (...given: [] | [undefined]) =>
      probe((pick) => pick(given.length === 0 ? MODEL : undefined)),
    /** What the picker shows as chosen. */
    chosen: () => probe(() => undefined),
  };
}
beforeEach(() => window.localStorage.clear());

describe("a model chosen for an agent, by project", () => {
  it("holds in its project, also on a page opened again, and nowhere else on the address", async () => {
    const shop = await page(info("shop", "/work/shop/.omega/studio.sqlite"));
    expect(await shop.first()).toBeUndefined();
    await shop.choose();
    expect(await shop.first()).toBe(MODEL);
    // Another project takes the port while the page is open, with an agent of that name; also one that has the same name in another folder.
    for (const other of [
      info("bakery", "/work/bakery/.omega/studio.sqlite"),
      info("shop", "/work/copy/shop/.omega/studio.sqlite"),
    ]) {
      shop.answer(other);
      expect(await shop.first()).toBeUndefined();
      expect(await (await page(other)).first()).toBeUndefined();
    }
    shop.answer(info("shop", "/work/shop/.omega/studio.sqlite"));
    expect(await shop.first()).toBe(MODEL);
    expect(await (await page(info("shop", "/work/shop/.omega/studio.sqlite"))).first()).toBe(MODEL);
  });

  it("is not taken over from a key without a project", async () => {
    for (const name of ["omega-studio-model", "omega-studio-switched"])
      window.localStorage.setItem(`${name}:${AGENT}`, MODEL);
    expect(
      await (await page(info("shop", "/work/shop/.omega/studio.sqlite"))).first(),
    ).toBeUndefined();
  });

  it("but for the offline echo model, which costs nothing: whoever picked it goes on with it", async () => {
    window.localStorage.setItem(`omega-studio-model:${AGENT}`, "echo");
    const shop = await page(info("shop", "/work/shop/.omega/studio.sqlite"));
    expect(await shop.chosen()).toBe("echo");
    // A choice made in the project counts from then on, "none" too.
    await shop.choose();
    expect(await (await page(info("shop", "/work/shop/.omega/studio.sqlite"))).first()).toBe(MODEL);
    await shop.choose(undefined);
    expect(
      await (await page(info("shop", "/work/shop/.omega/studio.sqlite"))).chosen(),
    ).toBeUndefined();
    window.localStorage.setItem(`omega-studio-model:${AGENT}`, MODEL);
    expect(
      await (await page(info("bakery", "/work/bakery/.omega/studio.sqlite"))).chosen(),
    ).toBeUndefined();
  });

  it("with a store in memory alone it holds on this page, until the server was away", async () => {
    const memory = await page(info("shop", null));
    await memory.choose();
    expect(await memory.first()).toBe(MODEL);
    memory.answer(info("shop", null), false);
    expect(await memory.first()).toBe(MODEL);
    memory.answer(info("shop", null));
    expect(await memory.first()).toBeUndefined();
    expect(window.localStorage.length).toBe(0);
    expect(await (await page(info("shop", null))).first()).toBeUndefined();
  });
});

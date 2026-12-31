// @vitest-environment jsdom
// Two projects on one port share the browser's storage and often the agent's name: an input typed in one is never offered in the other.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { Composer } from "./Composer.js";

const page = vi.hoisted(() => ({ info: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useOptionalConnection: () => ({
    connection: { info: page.info },
    epoch: 0,
    gate: { kind: "ready" },
  }),
}));
vi.mock("./carried-text.js", () => ({ useUnsentText: () => () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const project = (name: string, folder: string) =>
  ({
    project: { name, source: "manifest", entries: 1, loadErrors: 0 },
    store: { kind: "sqlite", location: `${folder}/.omega/studio.sqlite`, deletesRuns: true },
  }) as unknown as StudioInfo;
let root: Root, host: HTMLElement;
const open = async (info: StudioInfo) => {
  page.info = info;
  await act(async () => root?.unmount());
  root = createRoot(host);
  await act(async () =>
    root.render(
      <Composer
        entryId="quote"
        agent="Quote"
        schema={null}
        lastInput={undefined}
        phase={{ kind: "idle" }}
        busy={false}
        problem={undefined}
        onSend={() => undefined}
        onCancel={() => undefined}
        onContinue={() => undefined}
      />,
    ),
  );
};
const offered = () =>
  [...host.querySelectorAll('[data-testid="recent-input"]')].map((item) =>
    item.getAttribute("title"),
  );
beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("offers an earlier input only in the project it was sent in", async () => {
  await open(project("workshop", "/work/workshop"));
  const box = host.querySelector<HTMLTextAreaElement>("#run-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      box,
      '{"bike":"Amrei"}',
    );
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="run-submit"]')!.click();
  });
  expect(offered()).toEqual(['{"bike":"Amrei"}']);

  await open(project("optician", "/work/optician"));
  expect(offered()).toEqual([]);
  expect(host.textContent).not.toContain("earlier");
  // Two copies of one project have one name, and each its own runs.
  await open(project("workshop", "/work/workshop-copy"));
  expect(offered()).toEqual([]);

  await open(project("workshop", "/work/workshop"));
  expect(offered()).toEqual(['{"bike":"Amrei"}']);
});

it("gives a list kept before lists named their project to nobody", async () => {
  window.localStorage.setItem("omega-studio-inputs:quote", '[{"bike":"Amrei"}]');
  await open(project("optician", "/work/optician"));
  expect(offered()).toEqual([]);
});

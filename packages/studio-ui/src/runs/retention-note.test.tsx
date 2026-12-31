// @vitest-environment jsdom
// The timed clean-up said on the page: the rule before anything goes, what the last one took, and nothing where nothing goes.
import type { StudioInfo } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpSheet } from "../app/HelpSheet.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { RetentionNote } from "./RetentionNote.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const RULE = { maxAgeDays: 30, maxBytes: 2 * 1024 ** 3 };
type Retention = StudioInfo["store"]["retention"];
const info = (retention: Retention, name = "omega dev"): StudioInfo =>
  ({
    protocol: "studio-protocol/1.0",
    supported: ["1.0"],
    server: { name, version: "0.0.1" },
    project: { name: "desk", source: "manifest", entries: 1, loadErrors: 0 },
    capabilities: ["runs"],
    store: {
      kind: "sqlite",
      location: "/p/studio.sqlite",
      deletesRuns: true,
      ...(retention === undefined ? {} : { retention }),
    },
    tracing: { futureAgi: "off" },
    docs: { openapi: null, html: null },
    limits: { maxBodyBytes: 1024, outputTruncationBytes: false },
  }) as StudioInfo;

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

/** The page opened with the first answer; what the element asks once it is shown gets the last one. */
async function mount(element: ReactElement, first: StudioInfo, later = first) {
  const connection = new StudioConnection(window.location.origin, "k");
  const read = vi.spyOn(connection.api, "info").mockResolvedValue(first);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const show = (shown?: ReactElement) =>
    act(async () =>
      root!.render(<ConnectionProvider connection={connection}>{shown}</ConnectionProvider>),
    );
  await show();
  read.mockClear().mockResolvedValue(later);
  await show(element);
  return { read };
}
const note = () => host!.querySelector('[data-testid="retention-note"]')?.textContent;

describe("the clean-up's rule on the page", () => {
  it("says how long a chat stays before one has gone", async () => {
    await mount(<RetentionNote of="chats" className="quiet" />, info(RULE));
    expect(note()).toBe(
      "A chat is kept for 30 days after its last message, or less while Studio's store holds more than 2 GB.",
    );
  });

  it("says what a clean-up took since the page was opened, also where nothing is listed any more", async () => {
    const at = new Date().toISOString();
    await mount(
      <RetentionNote of="chats" rule={false} className="quiet" />,
      info(RULE),
      info({ ...RULE, removed: { at, runs: 1880 } }),
    );
    expect(note()).toMatch(/^The last clean-up removed 1,880 runs \(\d+:\d\d [AP]M\)\.$/);
    expect(host!.querySelector("time")?.dateTime).toBe(at);
  });

  it.each([
    ["keeps everything", null],
    ["does not tell its rule", undefined],
  ])("says nothing for a server that %s, and asks it nothing", async (_what, retention) => {
    const { read } = await mount(<RetentionNote of="runs" className="quiet" />, info(retention));
    expect(note()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Help", () => {
  it("says the rule for runs and chats, and how to keep everything in omega dev", async () => {
    await mount(<HelpSheet close={() => undefined} />, info(RULE));
    expect(note()).toBe(
      "Ended runs are kept for 30 days, and a chat with all its runs for 30 days after its last message, or less while Studio's store holds more than 2 GB." +
        " To keep everything, start omega dev with OMEGA_STUDIO_RETENTION=off.",
    );
  });

  it("does not tell a person on a served Studio how to start the server", async () => {
    await mount(<HelpSheet close={() => undefined} />, info(RULE, "omega serve"));
    expect(note()).toContain("30 days after its last message");
    expect(note()).not.toContain("OMEGA_STUDIO_RETENTION");
  });
});

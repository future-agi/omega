// @vitest-environment jsdom
// The runs list filtered by when a run started, its agent, its model, its feedback and by errors: the server filters by all of
// them, so each choice goes into its list read, and on the Runs page into the address. Every filter in use says so in a chip.
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { parseRoute, routeHash, type RunsRoute, type StudioPageRoute } from "../router/routes.js";
import { RunsScreen, RunsSheet } from "./RunsSheet.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z"),
  HOUR = 3_600_000;
const run = (id: string): StudioRunListItem => ({
  id,
  workflowId: "wf-support",
  traceId: `trace-${id}`,
  status: "succeeded",
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:00:01.000Z",
  lastCheckpointId: null,
  threadId: null,
  entryId: "support-agent",
  project: null,
});
let lists: URLSearchParams[] = [],
  analytics: URLSearchParams[] = [],
  answer = { runs: [run("run_a")], total: 3, nextOffset: 1 as number | null },
  analyticsStatus = 200;
const slice = (feedback: readonly { key: string; count: number }[] = []) => ({
  runs: 1,
  feedback: feedback.map((item) => ({ ...item, mean: 1 })),
});
const BUCKETS = [
  {
    total: slice([{ key: "thumbs", count: 2 }]),
    groups: [
      { key: "small-model", ...slice(), runs: 1 },
      { key: "(none)", ...slice(), runs: 1 },
    ],
  },
  {
    total: slice([{ key: "correctness", count: 5 }]),
    groups: [{ key: "big-model", ...slice(), runs: 9 }],
  },
];
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") {
    lists.push(url.searchParams);
    return json(200, answer);
  }
  if (url.pathname === "/studio/v1/entries")
    return json(200, {
      entries: [
        { id: "support-agent", label: "Support" },
        { id: "a", label: "Twin" },
        { id: "b", label: "Twin" },
      ],
    });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
class Client extends StudioClient {
  override getRunAnalytics(query: Record<string, string>) {
    analytics.push(new URLSearchParams(query));
    return analyticsStatus === 200
      ? Promise.resolve({ buckets: BUCKETS } as never)
      : Promise.reject(new Error("You may not read run analytics."));
  }
}
const api = new Client({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() {
    return { store: { deletesRuns: true } };
  },
};
/** Each test is a connection of its own: what one has read is not another's. */
let epoch = 0;
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch, gate: { kind: "ready" } }),
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../monitor/monitor-time.js", async (original) => ({
  ...(await original<typeof import("../monitor/monitor-time.js")>()),
  monitorBrowserZone: () => "Asia/Kolkata",
}));

let root: Root | undefined,
  host = document.createElement("div");
/** The Runs page as App shows it: what it navigates to is its next address. */
let hash = "";
function Page({ start }: { readonly start: string }): ReactElement {
  const [route, setRoute] = useState(() => parseRoute(start) as RunsRoute);
  const { kind: _kind, ...filter } = route;
  return (
    <RunsScreen
      navigate={(next: StudioPageRoute) => {
        hash = routeHash(next);
        setRoute(parseRoute(hash) as RunsRoute);
      }}
      {...filter}
    />
  );
}
const settle = async (ms = 0) => {
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms / 6);
    });
};
const mount = async (element: ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  await settle();
};
const at = <T extends HTMLElement>(id: string): T => {
  const found = host.querySelector<T>(`[data-testid="${id}"]`);
  if (found === null) throw new Error(`no ${id} on the page`);
  return found;
};
const has = (id: string) => host.querySelector(`[data-testid="${id}"]`) !== null;
const click = async (id: string) => {
  await act(async () => {
    at(id).click();
  });
  await settle();
};
const type = async (id: string, value: string, commit?: "Enter" | "blur") => {
  const field = at<HTMLInputElement | HTMLSelectElement>(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(
      new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
  if (commit === "Enter")
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  if (commit === "blur")
    await act(async () => {
      field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
  await settle();
};
const options = (id: string) =>
  [...at<HTMLSelectElement>(id).options].map((option) => option.textContent);
const chips = () =>
  [...host.querySelectorAll("[data-chip]")].map(
    (chip) => chip.querySelector(".runs-chip-words")!.textContent,
  );
const asked = () =>
  Object.fromEntries([...lists.at(-1)!].filter(([name]) => name !== "limit" && name !== "offset"));

// The fields are a chunk of their own: loaded here, so that opening them is a matter of ticks and not of the disk.
beforeAll(async () => {
  await import("./RunsMoreFilters.js");
});
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: NOW });
  lists = [];
  analytics = [];
  analyticsStatus = 200;
  epoch += 1;
  hash = "";
  answer = { runs: [run("run_a")], total: 3, nextOffset: 1 };
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  host.remove();
  vi.useRealTimers();
});

describe("the Runs page's address", () => {
  it("keeps every filter, and drops what is none", () => {
    const all =
      "#/runs?project=none&status=failed%2Cinterrupted&started=24h&entry=support-agent&model=big-model&feedbackKey=thumbs&feedbackValue=true";
    expect(parseRoute(all)).toEqual({
      kind: "runs",
      project: "none",
      status: "failed,interrupted",
      started: "24h",
      entry: "support-agent",
      model: "big-model",
      feedbackKey: "thumbs",
      feedbackValue: "true",
    });
    expect(routeHash(parseRoute(all))).toBe(all);
    expect(parseRoute("#/runs?since=2026-12-19T00:00:00Z&until=soon")).toEqual({
      kind: "runs",
      since: "2026-12-19T00:00:00.000Z",
    });
    expect(parseRoute("#/runs?started=24h&since=2026-12-19T00:00:00Z")).toEqual({
      kind: "runs",
      started: "24h",
    });
    expect(parseRoute("#/runs?started=toString&status=toString&feedbackValue=true&entry=")).toEqual(
      { kind: "runs" },
    );
  });
});

describe("the runs list, filtered", () => {
  it("asks the server for what the address says, names each filter in a chip, and numbers no run", async () => {
    await mount(
      <Page start="#/runs?status=failed%2Cinterrupted&started=24h&entry=support-agent&model=big-model&feedbackKey=thumbs&feedbackValue=true" />,
    );
    expect(asked()).toEqual({
      status: "failed,interrupted",
      since: new Date(NOW - 24 * HOUR).toISOString(),
      entry: "support-agent",
      model: "big-model",
      feedbackKey: "thumbs",
      feedbackValue: "true",
    });
    expect(chips()).toEqual([
      "Started: Last 24 hours",
      "Agent: Support",
      "Model: big-model",
      "Feedback: thumbs = true",
    ]);
    expect(at<HTMLSelectElement>("runs-status").selectedOptions[0]!.textContent).toBe(
      "Failed or interrupted",
    );
    expect(has("runs-row-label")).toBe(false);
    // The fields and what they need are read only when somebody opens them.
    expect([has("runs-more-fields"), analytics]).toEqual([false, []]);
  });

  it("Load more goes on in the list that was read, however long ago that was", async () => {
    await mount(<Page start="#/runs?started=1h" />);
    const since = lists[0]!.get("since");
    vi.setSystemTime(NOW + HOUR);
    await click("runs-more");
    expect([lists.at(-1)!.get("since"), lists.at(-1)!.get("offset")]).toEqual([since, "1"]);
  });

  it("asks for the terminal's saved chats only where the server holds them to the filter", async () => {
    await mount(<Page start="#/runs" />);
    expect(asked()).toEqual({ include: "chat" });
    await act(async () => {
      root!.unmount();
    });
    await mount(<Page start="#/runs?feedbackKey=thumbs" />);
    expect(asked()).toEqual({ include: "chat", feedbackKey: "thumbs" });
    for (const filter of ["started=7d", "until=2026-12-19T00:00:00Z", "entry=a", "model=b"]) {
      await act(async () => {
        root!.unmount();
      });
      await mount(<Page start={`#/runs?${filter}`} />);
      expect(lists.at(-1)!.has("include"), filter).toBe(false);
    }
  });

  it("a chip takes its filter off, Clear all filters takes all, and focus stays on the page", async () => {
    await mount(<Page start="#/runs?project=none&status=failed&entry=(none)&model=(none)" />);
    expect(chips()).toEqual(["Agent: No agent", "Model: No model recorded"]);
    await click("runs-chip-remove-entry");
    expect(hash).toBe("#/runs?project=none&status=failed&model=%28none%29");
    expect(document.activeElement).toBe(at("runs-more-filters"));
    await click("runs-filters-clear");
    expect(hash).toBe("#/runs");
    expect([chips(), has("runs-filters-clear"), asked()]).toEqual([[], false, { include: "chat" }]);
  });

  it("an empty list says that the filters leave nothing", async () => {
    answer = { runs: [], total: 0, nextOffset: null };
    await mount(<Page start="#/runs?model=big-model" />);
    expect(at("runs-empty").textContent).toBe("No runs match these filters.");
  });
});

describe("More filters", () => {
  const open = async (start = "#/runs") => {
    await mount(<Page start={start} />);
    await click("runs-more-filters");
    await settle();
  };

  it("offers the project's agents and the models of the last 30 days, the most used first", async () => {
    await open();
    expect(at("runs-more-filters").getAttribute("aria-expanded")).toBe("true");
    expect(Object.fromEntries(analytics[0]!)).toEqual({
      since: new Date(NOW - 30 * 24 * HOUR).toISOString(),
      until: new Date(NOW).toISOString(),
      bucket: "day",
      by: "model",
    });
    expect(options("runs-entry")).toEqual([
      "All agents",
      "Support",
      "Twin (a)",
      "Twin (b)",
      "No agent",
    ]);
    expect(options("runs-model")).toEqual([
      "All models",
      "big-model",
      "small-model",
      "No model recorded",
    ]);
    await type("runs-entry", "b");
    await type("runs-model", "small-model");
    await type("runs-started", "7d");
    expect(hash).toBe("#/runs?started=7d&entry=b&model=small-model");
    expect(asked()).toEqual({
      since: new Date(NOW - 7 * 24 * HOUR).toISOString(),
      entry: "b",
      model: "small-model",
    });
  });

  it("asks for the models once while the page is open, and again after a read that failed", async () => {
    analyticsStatus = 403;
    await open();
    expect(analytics).toHaveLength(1);
    analyticsStatus = 200;
    const again = async () => {
      await click("runs-more-filters");
      await click("runs-more-filters");
      await settle();
    };
    await again();
    expect(options("runs-model")).toContain("big-model");
    await again();
    await again();
    expect(options("runs-model")).toContain("big-model");
    expect(analytics).toHaveLength(2);
  });

  it("keeps a chosen agent and model that are offered no more, and says when the models cannot be read", async () => {
    analyticsStatus = 403;
    await open("#/runs?entry=gone-agent&model=old-model");
    expect([
      at<HTMLSelectElement>("runs-entry").value,
      at<HTMLSelectElement>("runs-model").value,
    ]).toEqual(["gone-agent", "old-model"]);
    expect(options("runs-model")).toEqual(["All models", "old-model"]);
    expect(at("runs-more-fields").textContent).toContain(
      "The models could not be read: You may not read run analytics.",
    );
  });

  it("takes a feedback key and value when the person is done with them, and an offered key at once", async () => {
    await open();
    expect(has("runs-feedback-value")).toBe(false);
    await type("runs-feedback-key", "corr");
    expect(hash).toBe("");
    await type("runs-feedback-key", "correctness");
    expect(hash).toBe("#/runs?feedbackKey=correctness");
    await type("runs-feedback-value", " 0.5 ", "blur");
    expect(hash).toBe("#/runs?feedbackKey=correctness&feedbackValue=0.5");
    await type("runs-feedback-key", "tone", "Enter");
    expect(hash, "the value was typed for the other key").toBe("#/runs?feedbackKey=tone");
    await type("runs-feedback-key", "", "Enter");
    expect(hash).toBe("#/runs");
  });

  it("takes two times on the reader's clock, each of them on its own, and refuses them the wrong way round", async () => {
    await open();
    await type("runs-started", "between");
    expect([hash, lists.length]).toEqual(["#/runs", 1]);
    // A year that is still being typed is no time yet.
    await type("runs-since", "0202-12-19T09:30");
    await settle(600);
    expect(hash).toBe("#/runs");
    await type("runs-since", "2026-12-19T09:30");
    await settle(600);
    expect(asked()).toEqual({ since: "2026-12-19T04:00:00.000Z" });
    expect(at<HTMLInputElement>("runs-since").value).toBe("2026-12-19T09:30");
    await type("runs-until", "2026-12-18T09:30", "blur");
    expect(at("runs-more-fields").querySelector('[role="alert"]')!.textContent).toBe(
      "The first time must be before the second.",
    );
    expect(asked()).toEqual({ since: "2026-12-19T04:00:00.000Z" });
    await type("runs-until", "2026-12-19T10:30", "blur");
    expect(asked()).toEqual({
      since: "2026-12-19T04:00:00.000Z",
      until: "2026-12-19T05:00:00.000Z",
    });
    await click("runs-chip-remove-started");
    expect(hash).toBe("#/runs");
    expect(at<HTMLInputElement>("runs-since").value).toBe("");
  });

  it.each([
    ["its chip", "runs-chip-remove-started"],
    ["Clear all filters", "runs-filters-clear"],
  ])("a typed time that %s took off stays off, with the fields open", async (_way, button) => {
    await open();
    await type("runs-started", "between");
    await type("runs-since", "2026-12-19T09:30");
    await settle(600);
    expect(hash).toBe("#/runs?since=2026-12-19T04%3A00%3A00.000Z");
    await click(button);
    await settle(1200);
    expect([hash, chips()]).toEqual(["#/runs", []]);
    // Clear all also takes back that the person asked for two times; the chip leaves the two fields, empty.
    if (button === "runs-filters-clear") {
      expect([at<HTMLSelectElement>("runs-started").value, has("runs-since")]).toEqual(["", false]);
    } else expect(at<HTMLInputElement>("runs-since").value).toBe("");
  });

  it("a feedback key that its chip took off does not stand in its field again", async () => {
    await open();
    await type("runs-feedback-key", "tone", "Enter");
    await type("runs-feedback-value", "warm", "Enter");
    await click("runs-chip-remove-feedback");
    expect(at<HTMLInputElement>("runs-feedback-key").value).toBe("");
    await type("runs-feedback-key", at<HTMLInputElement>("runs-feedback-key").value, "blur");
    expect(hash).toBe("#/runs");
  });

  it("works on the Runs sheet of an agent's page as well, which has no address", async () => {
    await mount(<RunsSheet close={() => undefined} />);
    await click("runs-more-filters");
    await settle();
    await type("runs-entry", "support-agent");
    expect(asked()).toEqual({ entry: "support-agent" });
    expect([chips(), hash]).toEqual([["Agent: Support"], ""]);
  });
});

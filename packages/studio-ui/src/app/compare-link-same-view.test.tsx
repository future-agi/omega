// @vitest-environment jsdom
// A comparison's address opens the drawer that it was made in: Compare saved points, which has a sentence for each change, writes that it
// was there; a link without that word, from an older Studio too, opens Compare checkpoints across runs, as it did.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { linkedOrigin, writeLink, writeOrigin } from "../compare/write-link.js";
import { isGraphRoute, parseRoute, routeHash, type GraphRoute } from "../router/routes.js";
import { useRoute } from "../router/useRoute.js";
import { useCompareDeepLink } from "./EntryView.js";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";

vi.mock("../compare/CheckpointCompare.js", () => ({
  CheckpointCompareDrawer: () => <p data-testid="opened">across runs</p>,
}));
vi.mock("../compare/CompareDrawer.js", () => ({
  CompareDrawer: () => <p data-testid="opened">saved points</p>,
}));

const pair = {
  left: { runId: "run-a", checkpointId: "a1" },
  right: { runId: "run-b", checkpointId: "b,1" },
};
const RunPage = ({ route }: { readonly route: GraphRoute }) => {
  const drawers = useRunDrawer(route.runId);
  useCompareDeepLink(route, drawers);
  return (
    <RunDrawerHost
      control={drawers}
      entryId="entry"
      runId={route.runId}
      threadId={undefined}
      run={undefined}
    />
  );
};
const Page = () => {
  const [route] = useRoute();
  return isGraphRoute(route) ? <RunPage route={route} /> : null;
};
async function opened(hash: string, drawer = true): Promise<string | undefined> {
  window.history.replaceState(null, "", hash);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<Page />));
  // The drawer is a chunk of its own: on a busy machine it comes later than the first settled import.
  const words = () => host.querySelector('[data-testid="opened"]')?.textContent ?? undefined;
  const until = Date.now() + (drawer ? 10_000 : 0);
  do
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  while (words() === undefined && Date.now() < until);
  const shown = words();
  await act(async () => root.unmount());
  host.remove();
  return shown;
}
afterEach(() => {
  vi.unstubAllGlobals();
});

it("opens Compare saved points again after a reload", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=run-a");
  writeLink(pair);
  const written = window.location.hash;
  expect(parseRoute(written)).toMatchObject({ compare: pair });
  expect(await opened(written)).toBe("saved points");
  expect(
    await opened(
      routeHash({ kind: "entry", entryId: "entry", runId: "run-a", xray: 0, compare: pair }),
    ),
  ).toBe("across runs");
  expect(await opened("#/e/entry?run=run-a", false)).toBeUndefined();
  // In a conversation, where the Runs page sends its comparisons.
  const thread = { kind: "thread", threadId: "chat", runId: "run-b", xray: 0 } as const;
  expect(await opened(routeHash({ ...thread, compare: { ...pair, points: true } }))).toBe(
    "saved points",
  );
}, 30_000);

it("takes the word out with the comparison, and says it of a whole pair only", () => {
  window.history.replaceState(null, "", "#/e/entry?run=run-a");
  writeLink(pair);
  expect(window.location.hash).toContain("cmpas=points");
  writeLink(undefined);
  expect(window.location.hash).toBe("#/e/entry?run=run-a");
  expect(parseRoute("#/e/entry?cmp=run-a,a1,,&cmpas=points")).toMatchObject({
    compare: { left: pair.left },
  });
  expect(routeHash(parseRoute("#/e/entry?cmp=run-a,a1,,&cmpas=points"))).not.toContain("cmpas");
  expect(routeHash(parseRoute("#/e/entry?run=run-a&cmpas=points"))).toBe("#/e/entry?run=run-a");
});

it("names the run whose comparison with the run it came from is open", () => {
  window.history.replaceState(null, "", "#/t/chat?run=run-c");
  expect(linkedOrigin()).toBeUndefined();
  writeOrigin("run-b");
  expect(window.location.hash).toBe("#/t/chat?run=run-c&origin=run-b");
  expect(linkedOrigin()).toBe("run-b");
  writeOrigin(undefined);
  expect(window.location.hash).toBe("#/t/chat?run=run-c");
});

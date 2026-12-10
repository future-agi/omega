// persistentCdpSession: one long-lived browser (a Chromium the test starts with a DevTools port),
// reached by a first client that opens two tabs and a second client that restores them.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

interface SavedTabs {
  activeTabId?: string;
  tabOrder?: readonly string[];
}

export async function main(cdpEndpoint = "http://127.0.0.1:9222", site = "http://127.0.0.1:8080/") {
  let saved: SavedTabs = {};
  const connect = () =>
    createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint, // (1)
      persistentCdpSession: {
        sessionId: "workspace-1",
        ...saved, // (2)
        onTabsChange: (tabs) => (saved = { ...saved, tabOrder: tabs.map((tab) => tab.id) }),
        onActiveTabChange: (tabId) => (saved = { ...saved, activeTabId: tabId }) // (3)
      },
      screenshot: false
    });

  const first = connect();
  first.bindSession("workspace-1"); // (4)
  await first.open({ url: site });
  await first.openTab(new URL("/orders", site).href);
  await first.close(); // (5)

  const second = connect();
  second.bindSession("workspace-1");
  const tabs = await second.listTabs();
  const lines = [
    `saved by the first client: ${saved.tabOrder?.length} tab ids, ` +
      `active tab ${saved.activeTabId === undefined ? "missing" : "saved"}`,
    `second client: ${tabs.length} tabs, active ${new URL(second.currentUrl()).pathname}`
  ];
  try {
    second.bindSession("workspace-2");
  } catch (error) {
    lines.push(`bind workspace-2: ${(error as Error).message}`); // (6)
  }
  await second.close();
  try {
    createOmegaPlaywrightBrowserToolsProvider({
      persistentCdpSession: { sessionId: "workspace-1" }
    });
  } catch (error) {
    lines.push(`without cdpEndpoint: ${(error as Error).message}`);
  }
  for (const line of lines) console.log(line);
  return { lines, saved };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);

// Runs one provider-options example against the fixture site on loopback (and, for the examples
// that attach, a Chromium with a DevTools port), with port numbers masked so the printed lines
// are stable:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> snapshot-limits
import { MODELS } from "../../../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCdpBrowser, type CdpBrowser } from "../../cdp-browser.ts";
import { startFixtureSite } from "../../fixture-site.ts";
import { main as allowedOrigins } from "./allowed-origins.ts";
import { main as attach } from "./attach.ts";
import { main as containerResolver } from "./container-resolver.ts";
import { main as contextAndId } from "./context-and-id.ts";
import { main as frameWatchdog } from "./frame-watchdog.ts";
import { main as newTabs } from "./new-tabs.ts";
import { main as permissions } from "./permissions.ts";
import { main as perCall } from "./per-call.ts";
import { main as persistentSession } from "./persistent-session.ts";
import { main as screenshots } from "./screenshots.ts";
import { main as snapshotLimits } from "./snapshot-limits.ts";
import { main as storageState } from "./storage-state.ts";
import { main as vncEndpoint } from "./vnc-endpoint.ts";

/** The pages open in a Chromium started for an example, as the DevTools endpoint lists them. */
async function openPages(browser: CdpBrowser): Promise<string[]> {
  const targets = (await (await fetch(`${browser.endpoint}/json/list`)).json()) as {
    type: string;
    url: string;
  }[];
  return targets.filter((target) => target.type === "page").map((target) => target.url);
}

async function withCdpBrowser<T>(run: (browser: CdpBrowser) => Promise<T>): Promise<T> {
  const browser = await startCdpBrowser();
  try {
    return await run(browser);
  } finally {
    await browser.stop();
  }
}

export const EXAMPLES: Record<string, (site: string) => Promise<unknown>> = {
  "snapshot-limits": snapshotLimits,
  screenshots,
  "context-and-id": contextAndId,
  "allowed-origins": allowedOrigins,
  attach: (site) =>
    withCdpBrowser(async (browser) => {
      const page = await attach(browser.endpoint, site);
      console.log(`browser still running after close(): ${await browser.alive()}`);
      return page;
    }),
  "persistent-session": (site) =>
    withCdpBrowser((browser) => persistentSession(browser.endpoint, site)),
  "vnc-endpoint": () => vncEndpoint(),
  "container-resolver": (site) =>
    withCdpBrowser(async (browser) => {
      const lines = await containerResolver(browser.endpoint, site);
      console.log(`pages open in alice's container: ${(await openPages(browser)).join(", ")}`);
      return lines;
    }),
  "storage-state": storageState,
  "frame-watchdog": (site) => withCdpBrowser((browser) => frameWatchdog(browser.endpoint, site)),
  "new-tabs": newTabs,
  "per-call": perCall,
  permissions: (site) =>
    withReplay(
      {
        exchanges: [
          replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "browser_open", arguments: { url: site } }] }),
          replyExchange(MODELS.openai, { id: "02", text: "I could not open the page yet." }, { toolResultIncludes: ["grant"] })
        ]
      },
      () => permissions(site)
    )
};

export async function main(name: string) {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}; one of ${Object.keys(EXAMPLES).join(", ")}.`);
  const site = await startFixtureSite();
  const log = console.log;
  console.log = (...args: unknown[]) =>
    log(...args.map((arg) => String(arg).replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:<port>")));
  try {
    return await example(site.url);
  } finally {
    console.log = log;
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "");

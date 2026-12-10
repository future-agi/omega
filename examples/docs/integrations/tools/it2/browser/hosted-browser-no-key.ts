// Run hosted-browser.ts with no API key and no browser service: a Chromium on loopback with a
// DevTools port stands in for the remote browser, and the model's replies are recorded. After the
// run, the script lists the pages open in that browser and checks that it still answers.
import { withReplay } from "@omega/core/testing";
import { startCdpBrowser, type CdpBrowser } from "./cdp-browser.ts";
import { startFixtureSite } from "./fixture-site.ts";
import { recorded } from "./governed-agent-no-key.ts";
import { main as example } from "./hosted-browser.ts";

export async function main(startBrowser = startCdpBrowser, startSite = startFixtureSite) {
  const site = await startSite();
  let remote: CdpBrowser;
  try {
    remote = await startBrowser();
  } catch (error) {
    await site.close();
    throw error;
  }
  const log = console.log;
  console.log = (...args: unknown[]) =>
    log(...args.map((a) => String(a).replace(/(127\.0\.0\.1):\d+/g, "$1:<port>")));
  try {
    const run = await withReplay({ exchanges: recorded(site.url) }, () => example(remote.endpoint, site.url));
    const targets = (await (await fetch(`${remote.endpoint}/json/list`)).json()) as { type: string; url: string }[];
    const pages = targets.filter((target) => target.type === "page").map((target) => target.url);
    console.log(`pages open in the remote browser: ${pages.join(", ")}`);
    console.log(`remote browser still running after close(): ${await remote.alive()}`);
    return { ...run, site, pages };
  } finally {
    console.log = log;
    await remote.stop();
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

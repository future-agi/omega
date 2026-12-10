// The Playwright session provider records a real browser onto the same session contract: the
// browser tools drive a Chromium page, and the provider records each step as an event, stores
// screenshots and page text as artifacts, and closes with a receipt.
import {
  createAgentProcessRef,
  createInMemoryBrowserArtifactSink
} from "@omega/core";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  createPlaywrightBrowserSessionProvider
} from "@omega/browser-tools-provider";

export async function main(site: string) {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    allowedOrigins: [new URL(site).origin], // (1)
    screenshot: false
  });
  const sink = createInMemoryBrowserArtifactSink();
  const sessions = createPlaywrightBrowserSessionProvider({ // (2)
    page: browser,
    artifactSink: sink
  });
  try {
    const agentRef = createAgentProcessRef({ id: "proc-1", kind: "agent", agentName: "tracker" });
    const session = await sessions.openSession({ agentRef, task: "Check order 1042" });
    await browser.open({ url: site }); // (3)
    const navigation = await sessions.navigate(session.id, { url: site });
    const dom = await sessions.readDom(session.id);
    const where = new URL(navigation.currentUrl!).hostname;
    console.log(`recorded a page on ${where}: "${dom.text.split("\n")[0]}"`);
    const shot = navigation.capture;
    console.log(`screenshot stored as ${shot?.kind}, sha256 ${shot?.sha256?.length} hex`);
    const receipt = await sessions.closeSession(session.id);
    const counts = receipt.checks[0]?.assertions.slice(0, 2).join(", ");
    console.log(`closed: ${receipt.status}; ${counts}`);
    return { receipt };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!);

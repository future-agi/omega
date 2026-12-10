// containerResolver: one browser container per session. The resolver here knows one session's
// container (a Chromium the test starts with a DevTools port) and none for any other session.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type BrowserContainerAttachment,
  type BrowserContainerResolver
} from "@omega/browser-tools-provider";

export async function main(
  aliceCdpEndpoint = "http://127.0.0.1:9222",
  site = "http://127.0.0.1:8080/"
) {
  const running = new Map<string, BrowserContainerAttachment>();
  const containers: BrowserContainerResolver = {
    async resolve(sessionId) {
      if (sessionId !== "alice") return undefined; // (1)
      const cdpPort = Number(new URL(aliceCdpEndpoint).port);
      const attachment = {
        cdpEndpoint: aliceCdpEndpoint,
        vncEndpoint: { host: "127.0.0.1", novncPort: 6080, cdpPort }
      };
      running.set(sessionId, attachment); // (2)
      return attachment;
    },
    peek: (sessionId) => running.get(sessionId) // (3)
  };
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    containerResolver: containers,
    screenshot: false
  });
  const lines: string[] = [];
  try {
    for (const [sessionId, path] of [["alice", "/"], ["bob", "/orders"]] as const) {
      browser.bindSession(sessionId); // (4)
      const before = browser.canVnc();
      const page = await browser.open({ url: new URL(path, site).href });
      const vnc = browser.vncEndpoint();
      lines.push(
        `${sessionId}: ${page.title}; canVnc ${before} before the first page, ` +
          `${browser.canVnc()} after; noVNC port ${vnc?.novncPort ?? "none"}`
      );
    }
  } finally {
    await browser.close(); // (5)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);

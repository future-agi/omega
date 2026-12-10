// vncEndpoint: what the provider reports when a take-over asks whether it can offer the full
// desktop over noVNC. Building a provider starts no browser, so nothing is launched here.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(cdpEndpoint = "http://127.0.0.1:9222") {
  const plain = createOmegaPlaywrightBrowserToolsProvider();
  const desktop = createOmegaPlaywrightBrowserToolsProvider({
    cdpEndpoint, // (1)
    vncEndpoint: { host: "127.0.0.1", novncPort: 6080 } // (2)
  });
  const lines = [
    `without vncEndpoint: canVnc ${plain.canVnc()}, vncEndpoint ${plain.vncEndpoint()}`,
    `with vncEndpoint: canVnc ${desktop.canVnc()}, ` +
      `vncEndpoint ${JSON.stringify(desktop.vncEndpoint())}` // (3)
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

// resolveInjectedStorageState: each bound session gets a fresh browser context seeded with its own
// saved cookies. The example site's /whoami page reports the session cookie it received.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const cookie = (value: string) => ({
    name: "session",
    value,
    domain: new URL(site).hostname,
    path: "/",
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: "Lax" as const
  });
  const saved: Record<string, unknown> = {
    alice: { cookies: [cookie("alice")], origins: [] } // (1)
  };
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    resolveInjectedStorageState: (sessionId) => saved[sessionId], // (2)
    screenshot: false
  });
  const whoami = new URL("/whoami", site).href;
  const lines: string[] = [];
  try {
    lines.push(`no session bound: ${(await browser.open({ url: whoami })).textPreview}`); // (3)
    for (const sessionId of ["alice", "bob", "alice"]) {
      browser.bindSession(sessionId); // (4)
      lines.push(`${sessionId}: ${(await browser.open({ url: whoami })).textPreview}`);
    }
  } finally {
    await browser.close();
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

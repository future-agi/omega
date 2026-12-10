// bindSessionAllowedOrigins: one fixed origin boundary per bound session, which replaces the
// provider's allowedOrigins for that session. Only the fixture site on loopback is contacted: every
// refusal below happens before the browser sends a request.
import {
  BrowserOriginPolicyError,
  createOmegaPlaywrightBrowserToolsProvider
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    allowedOrigins: ["https://example.com"], // (1)
    screenshot: false
  });
  const lines: string[] = [];
  const open = async (session: string, url: string) => {
    try {
      lines.push(`${session} opens ${url}: ${(await browser.open({ url })).title}`);
    } catch (error) {
      const code = error instanceof BrowserOriginPolicyError ? error.code : undefined;
      lines.push(`${session} opens ${url}: refused, ${code ?? (error as Error).message}`);
    }
  };
  try {
    browser.bindSession("task-a");
    browser.bindSessionAllowedOrigins("task-a", [new URL(site).origin]); // (2)
    await open("task-a", site);
    await open("task-a", "https://example.com/"); // (3)
    try {
      browser.bindSessionAllowedOrigins("task-a", ["https://example.com"]); // (4)
    } catch (error) {
      lines.push(`task-a, a second list: ${(error as Error).message}`);
    }
    browser.bindSession("task-b");
    await open("task-b", "https://example.com/"); // (5)
  } finally {
    await browser.close();
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

// allowedOrigins: an exact-origin network boundary for the whole browser. A navigation, redirect,
// subresource, fetch, popup or form post to another origin is stopped before it leaves the machine.
import {
  BrowserOriginPolicyError,
  canonicalBrowserAllowedOrigins,
  createOmegaPlaywrightBrowserToolsProvider
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const origin = new URL(site).origin;
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    allowedOrigins: [origin], // (1)
    screenshot: false
  });
  const lines: string[] = [];
  try {
    const page = await browser.open({ url: site });
    lines.push(`open ${site}: ${page.title}`);
    for (const url of ["https://example.com/", `${origin.replace("127.0.0.1", "localhost")}/`]) {
      try {
        await browser.open({ url });
      } catch (error) {
        const code = error instanceof BrowserOriginPolicyError ? error.code : "other";
        lines.push(`open ${url}: refused, ${code}`); // (2)
      }
    }
  } finally {
    await browser.close();
  }
  const canonical = canonicalBrowserAllowedOrigins(["HTTPS://Example.COM:443"]); // (3)
  lines.push(`canonical: ${canonical.join(", ")}`);
  try {
    canonicalBrowserAllowedOrigins(["https://example.com/pricing"]);
  } catch (error) {
    lines.push(`https://example.com/pricing: ${(error as Error).message}`); // (4)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

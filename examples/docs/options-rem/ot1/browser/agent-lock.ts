// The take-over lock: lockAgentInput() pauses the methods the browser tools call, snapshot() included,
// while the tab methods a person drives keep working; unlockAgentInput() resumes, and discards the
// element refs of every snapshot taken before it.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  OMEGA_BROWSER_STALE_REF_ERROR_MARKER
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const attempt = async (label: string, call: () => Promise<unknown>) => {
    try {
      await call();
      lines.push(`${label}: ran`);
    } catch (error) {
      const { message } = error as Error;
      const stale = message.startsWith(OMEGA_BROWSER_STALE_REF_ERROR_MARKER); // (1)
      lines.push(`${label}: refused, ${stale ? "the ref is stale" : message}`);
    }
  };
  try {
    await browser.open({ url: new URL("/controls", site).href });
    const seen = await browser.snapshot({ action: "snapshot" });
    browser.lockAgentInput(); // (2)
    lines.push(`isAgentInputLocked(): ${browser.isAgentInputLocked()}`);
    await attempt("click", () => browser.click({ text: "Save" }));
    await attempt("captureNativeEvidence", () => browser.captureNativeEvidence());
    await attempt("navigateActiveTab", () =>
      browser.navigateActiveTab(new URL("/controls?takeover", site).href)); // (3)
    await attempt("snapshot", () => browser.snapshot({ action: "snapshot" })); // (4)

    browser.unlockAgentInput(); // (5)
    const ref = /button "Save" \[ref=([^\]]+)\]/.exec(seen.accessibilitySnapshot ?? "")?.[1];
    await attempt("click the snapshot's Save ref", () => browser.click({ ref: ref ?? "" }));
    const fresh = await browser.snapshot({ action: "snapshot" });
    const freshRef = /button "Save" \[ref=([^\]]+)\]/.exec(fresh.accessibilitySnapshot ?? "")?.[1];
    const saved = await browser.click({ ref: freshRef ?? "" });
    lines.push(`click Save after unlockAgentInput(): ${saved.title}`);
  } finally {
    await browser.close();
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

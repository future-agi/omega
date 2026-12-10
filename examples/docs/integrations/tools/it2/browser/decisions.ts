// How the governed agent's gate decides, call by call. decideBrowserAction is the one policy that
// both the approval handler and the pre-action authorizer consult; it needs no browser.
import { decideBrowserAction } from "@omega/browser-tools-provider";

const allow = new Set(["example.com"]); // (1)
const trustedTools = new Set(["browser_snapshot"]);

export const CASES: readonly (readonly [string, Record<string, string>, string])[] = [
  ["browser_open", { url: "https://example.com/pricing" }, ""],
  ["browser_open", { url: "https://docs.example.com/" }, ""],
  ["browser_open", { url: "https://example.net/" }, ""],
  ["browser_click", { selector: "#buy" }, "https://shop.example.com/cart"],
  ["browser_click", { selector: "#buy" }, "https://login.example.org/"], // (2)
  ["browser_type", { selector: "#q", text: "shoes" }, ""],
  ["browser_snapshot", {}, "https://login.example.org/"],
  ["browser_fill_form", { fields: "[]" }, "https://example.com/"] // (3)
];

export async function main() {
  const lines: string[] = [];
  for (const [toolName, args, currentUrl] of CASES) {
    const { allowed, reason } = decideBrowserAction({
      toolName,
      arguments: args,
      currentUrl, // (4)
      allow,
      trustedTools
    });
    lines.push(`${allowed ? "allow" : "deny "} ${toolName}: ${reason}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();

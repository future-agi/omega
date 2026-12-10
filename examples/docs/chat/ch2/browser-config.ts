// "/browser" on the customize page: the `browser` block of a chat config file, read by the chat's own
// config loader and parser, and the policy lines `/browser` prints for it. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/browser-config.ts
import { fileURLToPath } from "node:url";
import {
  browserOriginPolicyFromConfig,
  describeBrowserOriginPolicy
} from "../../../../packages/cli/dist/chat/browser-origin-policy.js";
import { pickChatConfig, readJsonFileSafely } from "../../../../packages/cli/dist/chat/config.js";

export const BROWSER_CONFIG = new URL("./config/browser.json", import.meta.url);

export async function main() {
  const config = pickChatConfig(readJsonFileSafely(fileURLToPath(BROWSER_CONFIG)));
  const policy = browserOriginPolicyFromConfig(config);
  return { config, policy, lines: describeBrowserOriginPolicy(policy) };
}

if (process.argv[1] === import.meta.filename) {
  for (const line of (await main()).lines) console.log(line);
}

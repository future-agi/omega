// Test-only preload: finish at the first model request, without sending it.
// This deliberately does not install the workspace resolver under test.
import { installNetworkGuard, markTestFetch } from "@future-agi/omega-core/testing";
installNetworkGuard();
globalThis.fetch = markTestFetch(async () => {
  console.log("agent-skills startup reached the fake model transport");
  process.exit(0);
});

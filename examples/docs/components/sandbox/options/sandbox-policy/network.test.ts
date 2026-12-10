// network on a local sandbox: macOS enforces "none" and "egress" with seatbelt and the proxy. Linux
// enforces "none" in a network namespace where the kernel allows unprivileged user namespaces and refuses
// every command otherwise, and refuses "egress". No command ever reaches the server it was denied.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { main } from "./network.ts";

const seatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

test("none and a host outside egressAllowlist never reach the server", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.equal(lines[0], "full                 HTTP 200 (curl exit 0)");
  if (seatbelt) {
    assert.deepEqual(lines.slice(1), [
      "none                 HTTP 000 (curl exit 7)",
      "egress, allowed      HTTP 200 (curl exit 0)",
      "egress, not allowed  HTTP 403 (curl exit 0)"
    ]);
    return;
  }
  assert.match(lines[1]!, /^none {17}(HTTP 000 \(curl exit 7\)|refused: Sandbox network 'none' cannot be enforced)/);
  for (const line of lines.slice(2)) {
    assert.match(line, /refused: Sandbox network 'egress' cannot be enforced for a local command on this host/);
  }
});

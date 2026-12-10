// describeSandboxNetworkNoneHost on this host, and on a simulated Ubuntu 24.04 (user namespaces restricted)
// with and without Docker: the policy moves to Docker only where Docker answers, and never to full network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { main } from "./network-none-host.ts";

const ubuntu = (docker: { usable: true; serverVersion: string } | { usable: false; reason: string }) => ({
  platform: "linux" as const,
  probeNamespace: () => ({
    ok: false as const,
    reason: "an unprivileged network namespace could not be created",
    restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
  }),
  probeDocker: () => docker
});

test("this host: macOS holds none locally; elsewhere the report decides", (t) => {
  t.mock.method(console, "log", () => {});
  const result = main();
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    assert.deepEqual(result, { backend: "local", mode: "local", image: undefined, network: "none", fix: undefined });
    return;
  }
  assert.equal(result.network, "none");
  assert.equal(result.mode, result.backend === "docker" ? "docker" : "local");
});

test("Ubuntu's default with Docker: a docker sandbox with network none", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(ubuntu({ usable: true, serverVersion: "29.2.1" })), {
    backend: "docker",
    mode: "docker",
    image: "node:22-bookworm",
    network: "none",
    fix: 'use a docker sandbox with network: "none" (Docker answers on this host), or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or opt in to full network with network: "full"'
  });
});

test("Ubuntu's default without Docker: the local sandbox stays, and the fix says what to change", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(ubuntu({ usable: false, reason: "no docker executable on PATH" })), {
    backend: "refused",
    mode: "local",
    image: undefined,
    network: "none",
    fix: 'install Docker and use a docker sandbox with network: "none", or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or opt in to full network with network: "full"'
  });
});

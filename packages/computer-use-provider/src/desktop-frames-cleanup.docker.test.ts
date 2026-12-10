import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { setup } from "./desktop-frames.test-support.js";
import { computerUseImageExists } from "./image.js";

/**
 * The in-container capture cleanup on real processes, run inside a throwaway container of the desktop image: its scan
 * of /proc is that container's, so it can end only what the test started there. (Run on a host, the scan would reach
 * every process carrying an `omega-frames-` tag, including other desktops' `docker exec` clients.)
 *
 *   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 pnpm --filter @omega/computer-use-provider exec vitest run src/desktop-frames-cleanup.docker.test.ts
 */
const LIVE = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
const PREFIX = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-test";
const IMAGE = "omega-computer-use:local";

/** Two tagged stand-ins (ids aaaaaaaa and bbbbbbbb), the cleanup run with `end` and `keep`, then which of the two survive. */
const DRIVER = [
  'cleanup=$1; end=$2; keep=$3; t=omega-frames-',
  'sh -c "sleep 60" "${t}aaaaaaaa" aaaaaaaa & a=$!',
  'sh -c "sleep 60" "${t}bbbbbbbb" bbbbbbbb & b=$!',
  'sleep 0.3',
  'sh -c "$cleanup" sh "$end" "$keep"',
  'sleep 0.3',
  'alive() { [ -d "/proc/$1" ] && ! grep -q "^State:[[:space:]]*Z" "/proc/$1/status"; }',
  'if alive $a; then printf "a=alive "; else printf "a=dead "; fi',
  'if alive $b; then echo "b=alive"; else echo "b=dead"; fi',
  'kill $a $b 2>/dev/null; true'
].join("\n");

describe.skipIf(!LIVE)("the frame cleanup script inside a container", () => {
  const name = `${PREFIX}-framescleanup-${randomBytes(3).toString("hex")}`;
  let cleanup = "";
  const run = (argv: readonly string[], timeoutMs = 30_000) => spawnCommandRunner(["docker", ...argv], { timeoutMs });

  beforeAll(async () => {
    const started = await run(["run", "--detach", "--pull", "never", "--name", name, "--network", "none", "--cap-drop", "ALL", "--user", "1000:1000", "--entrypoint", "sleep", IMAGE, "600"]);
    expect(started.code).toBe(0);
    const { desktop, calls } = setup();
    await desktop.start();
    const abort = new AbortController();
    void desktop.frames!({ signal: abort.signal });
    abort.abort();
    await vi.waitFor(() => expect(calls.some((argv) => argv.includes("-c") && argv[argv.indexOf("-c") + 1]!.includes("kill"))).toBe(true));
    const call = calls.find((argv) => argv.includes("-c") && argv[argv.indexOf("-c") + 1]!.includes("kill"))!;
    cleanup = call[call.indexOf("-c") + 1]!;
  }, 60_000);
  afterAll(async () => { await run(["rm", "--force", name]); }, 60_000);

  async function outcome(end: string, keep: string): Promise<string> {
    const result = await run(["exec", name, "sh", "-c", DRIVER, "sh", cleanup, end, keep]);
    return new TextDecoder().decode(result.stdout).trim();
  }

  it("ends the capture with the given id and leaves one with another id", async () => {
    expect(await outcome("aaaaaaaa", "")).toBe("a=dead b=alive");
  });

  it("sweeps every capture but the live one", async () => {
    expect(await outcome("", "bbbbbbbb")).toBe("a=dead b=alive");
    expect(await outcome("", "aaaaaaaa")).toBe("a=alive b=dead");
  });

  it("ends all captures when no id is kept", async () => {
    expect(await outcome("", "")).toBe("a=dead b=dead");
  });
});

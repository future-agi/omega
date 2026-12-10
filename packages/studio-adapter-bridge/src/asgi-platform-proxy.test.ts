// PROXY-ASGI-CHILD: an ASGI child gets the platform's proxy settings the same way a graph child does, and the platform wins over the
// project's inline variables. The spawn call is replaced by a recorder, so the evidence is the environment the child would be given.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ envs: [] as Array<Record<string, string>> }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (_program: string, _args: unknown, options: { env: Record<string, string> }) => { spawned.envs.push({ ...options.env }); throw new Error("sentinel-spawn"); }
}));
import { startAsgiApplication } from "./asgi.js";

const roots: string[] = [];
afterEach(() => { spawned.envs.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function attempt(variables: Record<string, string>, hostConfiguration: Record<string, string>): Promise<Record<string, string> | undefined> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "asgi-proxy-")));
  roots.push(root);
  await startAsgiApplication({ root, app: "app:app", environment: {}, dataDir: path.join(root, ".omega", "bridge", "asgi"), variables, hostConfiguration, output: () => undefined })
    .catch(() => undefined);
  return spawned.envs[0];
}

describe("PROXY-ASGI-CHILD", () => {
  it("the host's proxy settings reach an ASGI child", async () => {
    const env = await attempt({}, { HTTPS_PROXY: "http://proxy.internal:3128", NO_PROXY: "localhost" });
    expect(env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
    expect(env!.NO_PROXY).toBe("localhost");
  });
  it("the platform's settings replace the project's inline proxy variables", async () => {
    const env = await attempt({ HTTPS_PROXY: "http://project-proxy:1", http_proxy: "http://project-lower:2", ALL_PROXY: "socks5://project:3" }, { HTTPS_PROXY: "http://proxy.internal:3128" });
    expect(Object.keys(env!).filter((name) => /proxy/i.test(name))).toEqual(["HTTPS_PROXY"]);
    expect(env!.HTTPS_PROXY).toBe("http://proxy.internal:3128");
  });
});

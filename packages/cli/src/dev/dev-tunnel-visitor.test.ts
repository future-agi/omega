// The whole way of `omega dev --tunnel`: the real command's start, worker and server, and a stand-in for cloudflared that prints an
// address and remembers where it was told to send the visitors. Code can be read and saved at Studio's own door, never through the
// tunnel's: there the page, the agents and the runs are to look at, and nothing changes or starts.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  signInGuardInstalled,
  signInGuardNodeOption,
} from "../../../../scripts/lib/no-sign-in-guard.mjs";
import type { StudioDevHandle } from "./dev-command.js";
import { visitorPortOf } from "./dev-tunnel.js";

// The real protected worker refuses every preload: take out only the test setup's own (as dev-terminal-embed.test.ts).
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`))
    process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const started = vi.hoisted(() => ({ handle: undefined as StudioDevHandle | undefined }));
vi.mock("./dev-print.js", async (original) => ({
  ...(await original<typeof import("./dev-print.js")>()),
  printStudioDevStart: vi.fn(),
}));
vi.mock("./dev-start.js", async (original) => {
  const real = await original<typeof import("./dev-start.js")>();
  return {
    ...real,
    startStudioDev: async (...given: Parameters<typeof real.startStudioDev>) => {
      started.handle = await real.startStudioDev(...given);
      return started.handle;
    },
  };
});

const core = fileURLToPath(new URL("../../../core", import.meta.url));
const TUNNEL_PAGE = "https://made-up-name.trycloudflare.com";
const DESK = `import { createOmega, defineWorkflow, EchoModelProvider, inputStep, outputStep, tool, toolStep } from "@omega/core";
const count = tool({ name: "count_rooms", description: "Count rooms.", inputSchema: {}, execute: async () => ({ rooms: 3 }) });
export const workflow = defineWorkflow({ id: "desk", name: "Desk", steps: [inputStep(), toolStep("count", count, { label: "Count", arguments: {} }), outputStep("answer", { inputFrom: "nodes.count.content" })] });
export const app = (studio = {}) => createOmega({ ...studio, providers: [new EchoModelProvider()] });
`;
const SOURCE = "/studio/v1/entries/desk/nodes/count/source";
let root: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

it("sends the tunnel's visitors to a door where the project's code is neither read nor written", async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-tunnel-")));
  mkdirSync(path.join(root, "node_modules/@omega"), { recursive: true });
  symlinkSync(core, path.join(root, "node_modules/@omega/core"), "dir");
  writeFileSync(path.join(root, "package.json"), '{ "type": "module" }');
  writeFileSync(path.join(root, "desk.mjs"), DESK);
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "desk",
      entries: [{ id: "desk", kind: "workflow", module: "./desk.mjs", export: "workflow" }],
    }),
  );
  const told = path.join(root, "told.json");
  const standIn = path.join(root, "tunnel-stand-in.cjs");
  writeFileSync(
    standIn,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(told)}, JSON.stringify(process.argv.slice(2)));\nconsole.error(${JSON.stringify(TUNNEL_PAGE)});\nsetInterval(() => {}, 1_000);\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("OMEGA_TUNNEL_COMMAND", standIn);
  const printed: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed.push(String(chunk));
    return true;
  });
  const { studioDevCommand } = await import("./dev-command.js");
  const { printStudioDevStart } = await import("./dev-print.js");
  const running = studioDevCommand(["--project", root, "--port", "0", "--no-open", "--tunnel"]);
  try {
    await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalled(), { timeout: 60_000 });
    const { server } = started.handle!;
    const args = JSON.parse(readFileSync(told, "utf8")) as string[];
    const door = args[args.indexOf("--url") + 1]!;
    expect(door).toBe(`http://127.0.0.1:${visitorPortOf(server)}`);
    expect(args[args.indexOf("--http-host-header") + 1]).toBe(`127.0.0.1:${visitorPortOf(server)}`);
    expect(door).not.toBe(server.url);
    const ask = (base: string, method: string, route: string, body?: unknown) =>
      fetch(`${base}${route}`, {
        method,
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const here = (await (await ask(server.url, "GET", SOURCE)).json()) as {
      content: string;
      hash: string;
    };
    expect(here.content).toBe(DESK);
    const save = { content: `// saved\n${DESK}`, baseHash: here.hash };
    for (const [method, route, body] of [
      ["GET", SOURCE],
      ["PUT", SOURCE, save],
      ["POST", `${SOURCE}/undo`, { hash: here.hash }],
      ["POST", "/studio/v1/deploy", {}],
      ["POST", "/studio/v1/model-keys", { provider: "vertex", key: told }],
      ["POST", "/studio/v1/crons", {}],
      ["GET", "/studio/v1/crons"],
      ["PUT", "/studio/v1/store/items", {}],
      ["GET", "/studio/v1/store/items"],
      ["GET", "/studio/v1/deployments"],
      ["POST", "/studio/v1/runs", { entry: "desk", input: {} }],
      ["POST", "/studio/v1/threads", { entryId: "desk" }],
    ] as const) {
      const answer = await ask(door, method, route, body);
      expect(answer.status, `${method} ${route}`).toBe(403);
      expect(await answer.text(), `${method} ${route}`).toContain(
        "This is a shared link. It is for looking only.",
      );
    }
    expect(readFileSync(path.join(root, "desk.mjs"), "utf8")).toBe(DESK);
    for (const route of ["/", "/studio/v1/entries", "/studio/v1/threads", "/studio/v1/runs"])
      expect((await ask(door, "GET", route)).status, route).toBe(200);
    // At Studio's own door the same save goes through.
    expect((await ask(server.url, "PUT", SOURCE, save)).status).toBe(200);
    expect(readFileSync(path.join(root, "desk.mjs"), "utf8")).toBe(save.content);
    expect(printed.join("")).toContain(
      `Tunnel  ${TUNNEL_PAGE}  (Ctrl+C closes it)\nWhoever has this link and the key can read all runs this project has kept: what was typed, the answers and what the tools returned. They can't change or start anything.\n`,
    );
  } finally {
    await started.handle?.close().catch(() => undefined);
    await running.catch(() => undefined);
  }
}, 120_000);

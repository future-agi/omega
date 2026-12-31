// omega dev in a project whose Omega core is a link: the refusal names the link once, its version and the ways that work.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_SERVER_VERSION } from "../routes/info.js";
import { StudioWorkerHost } from "./host.js";
import { linkedCoreRefusal } from "./linked-core.js";

const NAME = "@future-agi/omega-core";
const GENERAL = "Studio loads that copy only when it can confirm";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A project beside `core`, a folder with a published core's package.json; `place` puts it into the project. */
function project(
  place: (core: string, slot: string) => void,
  version = "1.2.3",
  folder = "core",
): string {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-linked-core-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const core = path.join(base, folder),
    root = path.join(base, "project");
  mkdirSync(core, { recursive: true });
  writeFileSync(
    path.join(core, "package.json"),
    JSON.stringify({ name: NAME, version, type: "module", exports: "./index.js" }),
  );
  writeFileSync(path.join(core, "index.js"), "export {};\n");
  mkdirSync(path.join(root, "node_modules/@future-agi"), { recursive: true });
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "p",
      entries: [{ id: "a", kind: "agent", module: "./a.mjs", export: "a" }],
    }),
  );
  writeFileSync(path.join(root, "a.mjs"), `import "${NAME}";\nexport const a = {};\n`);
  place(core, path.join(root, "node_modules", NAME));
  return root;
}
const link = (core: string, slot: string) => symlinkSync(core, slot, "dir");

describe("a linked Omega core", () => {
  it("is named once, with its version, the word link and two ways that work, when omega dev starts", async () => {
    const root = project(link);
    const start = async (startupMode?: "serve") => {
      const host = await StudioWorkerHost.start({
        target: { kind: "project", path: root },
        root,
        ...(startupMode === undefined ? {} : { startupMode }),
        env: { HOME: root, TMPDIR: root, LANG: "C", OMEGA_HOME: root, OMEGA_FI_TRACING: "off" },
        workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
        typescript: { loader: "none", execArgv: [] },
      }).catch((error: unknown) => error as Error & { code?: string });
      if (host instanceof StudioWorkerHost) {
        await host.close();
        throw new Error("the linked core was loaded");
      }
      return host;
    };
    const refused = await start();
    expect(refused.code).toBe("ERR_OMEGA_MODULE_SCOPE");
    expect(refused.message).toBe(
      `Studio refused this project's own Omega core 1.2.3: node_modules/${NAME} is a link to a folder outside the project, and Studio loads a project's core only from a real folder in it. ` +
        `Install the published one with npm install ${NAME}@${STUDIO_SERVER_VERSION}, or put a copy of the linked one in its place with npm install --install-links ../core.`,
    );
    // omega serve knows the general sentence by its words and makes its own refusal of it.
    expect((await start("serve")).message).toContain(GENERAL);
  }, 60_000);

  it("leaves the general sentence to every other core", () => {
    expect(
      linkedCoreRefusal(
        project(() => undefined),
        "9.9.9",
      ),
      "none there",
    ).toBeUndefined();
    expect(
      linkedCoreRefusal(
        project((core, slot) => cpSync(core, slot, { recursive: true })),
        "9.9.9",
      ),
      "a real folder",
    ).toBeUndefined();
    expect(
      linkedCoreRefusal(
        project(link, "1.2.3", "node_modules/.pnpm/core/node_modules/core"),
        "9.9.9",
      ),
      "pnpm's store",
    ).toBeUndefined();
    expect(linkedCoreRefusal(path.join(tmpdir(), "omega-no-such-folder"), "9.9.9")).toBeUndefined();
  });

  it("repeats nothing of the linked folder that a shell or a terminal would act on", () => {
    const said = linkedCoreRefusal(project(link, "1.2.3\u001b[31m", "co$(id)re"), "9.9.9")!;
    expect(said).toContain("own Omega core: node_modules/");
    expect(said).toMatch(/--install-links <its folder>\.$/);
    expect(said).not.toMatch(/\u001b|\$\(/);
  });
});

// A Studio boundary refusal reaches the bin as an error with a fixed message and its local paths in `details`. The
// terminal shows the paths; crash telemetry, which reads name, message and stack only, carries none of them.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { boundaryRefusalDetailLines } from "./boundary-refusal-details.js";
import { buildScrubbedCrashReport } from "./telemetry/crash-scrub.js";

const MESSAGE =
  "The module file is outside the admitted project root and the installed Omega runtime directory.";

/** The error the host rebuilds from the worker's IPC reply (worker/ipc.ts StudioIpcRemoteError). */
function remoteRefusal(details: Readonly<Record<string, string>>): Error {
  return Object.assign(new Error(MESSAGE), {
    name: "StudioBoundaryRefusal",
    code: "POLICY_DENIED",
    details,
  });
}

const CASES: ReadonlyArray<{
  readonly label: string;
  readonly homeDir: string;
  readonly details: Readonly<Record<string, string>>;
  readonly private: readonly string[];
}> = [
  {
    label: "Windows, project on another drive",
    homeDir: "C:\\Users\\alice",
    details: {
      refusedFile: "D:\\work\\acme-payroll\\agents\\outside\\far.mjs",
      projectRoot: "D:\\work\\acme-payroll\\agents",
      installedRuntimeDir: "C:\\Program Files\\nodejs\\node_modules\\@future-agi\\omega",
    },
    private: ["acme-payroll", "D:\\work", "far.mjs", "Program Files"],
  },
  {
    label: "Windows, under the user profile",
    homeDir: "C:\\Users\\alice",
    details: {
      refusedFile: "C:\\Users\\alice\\clients\\acme-payroll\\agents\\outside\\far.mjs",
      projectRoot: "C:\\Users\\alice\\clients\\acme-payroll\\agents",
      installedRuntimeDir:
        "C:\\Users\\alice\\clients\\acme-payroll\\agents\\node_modules\\@future-agi\\omega",
    },
    private: ["alice", "clients", "acme-payroll", "far.mjs"],
  },
  {
    label: "macOS or Linux, under home",
    homeDir: "/home/alice",
    details: {
      refusedFile: "/home/alice/clients/acme-payroll/outside/far.mjs",
      projectRoot: "/home/alice/clients/acme-payroll/agents",
      installedRuntimeDir: "/home/alice/clients/acme-payroll/agents/node_modules/@future-agi/omega",
    },
    private: ["alice", "clients", "acme-payroll", "far.mjs"],
  },
];

describe("Studio boundary refusal: paths on the terminal, none in crash telemetry", () => {
  for (const sample of CASES) {
    it(`${sample.label}: the crash report carries no path, the terminal lines name them`, () => {
      const error = remoteRefusal(sample.details);
      const payload = JSON.stringify(buildScrubbedCrashReport(error, { homeDir: sample.homeDir }));
      for (const fragment of sample.private) expect(payload).not.toContain(fragment);
      expect(payload).not.toContain(MESSAGE);

      const lines = boundaryRefusalDetailLines(error);
      expect(lines).toContain(`Refused file: ${sample.details.refusedFile}`);
      expect(lines).toContain(`Admitted project root: ${sample.details.projectRoot}`);
      expect(lines).toContain(
        `Installed Omega runtime directory: ${sample.details.installedRuntimeDir}`,
      );
    });
  }

  it("names the folder that holds the project and its packages, as in a workspace, as the place to start", () => {
    const next = (refusedFile: string, projectRoot: string) =>
      boundaryRefusalDetailLines(remoteRefusal({ refusedFile, projectRoot, installedRuntimeDir: "/opt/omega" })).split("\n").at(-2);
    expect(next("C:\\work\\shop\\node_modules\\zod\\index.js", "C:\\work\\shop\\agents")).toContain(
      "Next: run omega dev in the folder that holds both (C:\\work\\shop) and name your module with --workflow",
    );
    expect(next("/srv/shop/node_modules/zod/index.js", "/srv/shop/agents")).toContain("(/srv/shop)");
    const elsewhere = "  Next: copy the file, or install its package, into the project folder.";
    expect(next("D:\\libs\\far.mjs", "C:\\work\\shop")).toBe(elsewhere);
    expect(next("/libs/far.mjs", "/srv/shop")).toBe(elsewhere);
  });

  it("names the root folder of a repository as the place for the omega.studio.json", () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-refusal-advice-")));
    try {
      const project = path.join(root, "packages", "agent");
      mkdirSync(project, { recursive: true });
      const next = (refusedFile: string) =>
        boundaryRefusalDetailLines(remoteRefusal({ refusedFile, projectRoot: project, installedRuntimeDir: "/opt/omega" })).split("\n").at(-2);
      const neighbour = path.join(root, "packages", "shared", "index.ts");
      expect(next(neighbour)).toContain(`in the folder that holds both (${path.join(root, "packages")})`);
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
      const advice = `Next: put the omega.studio.json in the repository's root folder (${root}), name your module there by its path from that folder, and run omega dev there; or`;
      expect(next(neighbour)).toContain(advice);
      expect(next(path.join(root, "node_modules", "ms", "index.js"))).toContain(advice);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says no project root was admitted yet for a refusal before the project loaded", () => {
    const lines = boundaryRefusalDetailLines(
      remoteRefusal({ refusedFile: "/srv/p/workflow.mjs", installedRuntimeDir: "/opt/omega" }),
    );
    expect(lines).toBe(
      "  Refused file: /srv/p/workflow.mjs\n  Admitted project root: none yet (the project had not loaded)\n  Installed Omega runtime directory: /opt/omega\n",
    );
  });

  it("prints nothing for other errors", () => {
    expect(boundaryRefusalDetailLines(new Error("boom"))).toBe("");
    expect(
      boundaryRefusalDetailLines(Object.assign(new Error("x"), { details: { path: "/a" } })),
    ).toBe("");
    expect(boundaryRefusalDetailLines("text")).toBe("");
    expect(boundaryRefusalDetailLines(null)).toBe("");
  });

it("names a locked Studio database on the terminal, and its path never reaches a crash report", () => {
  const lockedFile = "/home/alice/clients/acme-payroll/.omega/studio/studio.sqlite";
  const error = Object.assign(new Error("Another Omega process has this database open."), {
    errcode: 5,
    details: { lockedFile },
  });
  expect(boundaryRefusalDetailLines(error)).toBe(`  Locked file: ${lockedFile}\n`);
  const report = JSON.stringify(buildScrubbedCrashReport(error, { homeDir: "/home/alice" }));
  expect(report).not.toContain("acme-payroll");
  expect(report).not.toContain("alice");
});
});

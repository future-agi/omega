import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { workedInBefore } from "./earlier-work.js";
vi.mock("node:os", async (original) => {
  const real = await original<typeof import("node:os")>();
  return { ...real, homedir: vi.fn(real.homedir) };
});
const END = Date.parse("2026-12-20T12:00:00.000Z");
const BEFORE = "2026-12-20T11:59:59.999Z";
let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;
const line = (workspace: string, timestamp: unknown = BEFORE): string =>
  `${JSON.stringify({ id: "t", workspace, goal: "g", timestamp })}\n`;
/** Puts a file with lines in the Omega home. */
function records(text: string, ...at: string[]): string {
  const file = path.join(home, ...(at.length > 0 ? at : ["trajectories", "trajectories.jsonl"]));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}
const folderAt = (...names: string[]): string => {
  const folder = path.join(root, ...names);
  mkdirSync(folder, { recursive: true });
  return folder;
};
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-earlier-work-")));
  home = folderAt("omega");
  project = folderAt("disk", "project");
  env = { OMEGA_HOME: home };
});
afterEach(() => {
  vi.mocked(homedir).mockReset();
  rmSync(root, { recursive: true, force: true });
});
describe("a folder this person worked in before", () => {
  it("is known from the line a chat turn leaves, up to the time asked about", async () => {
    const turn = { goal: "g", model: "m", workspace: project, status: "completed" as const };
    const store = { env, workspaceRoot: project, autoDetect: false };
    await createTrajectDbBridge(store).recordTurn(turn);
    expect(workedInBefore(project, Date.now() + 60_000, env)).toBe(true);
    expect(workedInBefore(project, Date.now() - 60_000, env)).toBe(false);
  });
  it.each([
    ["a profile", ["profiles", "work", "trajectories", "trajectories.jsonl"]],
    ["a --user", ["trajectories", "users", "ann-12345678.jsonl"]],
    ["a --user of a profile", ["profiles", "work", "trajectories", "users", "ann-12345678.jsonl"]],
  ])("is known from the lines of %s", (_name, at) => {
    records(line(project), ...at);
    expect(workedInBefore(project, END, env)).toBe(true);
  });
  it("is the folder a link leads to, whatever name it is opened by", () => {
    records(line(project));
    const link = path.join(root, "link");
    symlinkSync(project, link, "junction");
    expect(workedInBefore(link, END, env)).toBe(true);
    records(line(link));
    expect(workedInBefore(project, END, env)).toBe(false);
  });
  it("is known also beside damaged lines and files", () => {
    records(`{\n\n[]\nnull\n{"workspace":1}\n${line(project, "?")}${line(project)}{"id":"cut`);
    records("\0\0", "trajectories", "users", "a.jsonl");
    mkdirSync(path.join(home, "profiles", "b", "trajectories", "trajectories.jsonl"), {
      recursive: true,
    });
    expect(workedInBefore(project, END, env)).toBe(true);
  });
  it("is not a folder above or below it, or one whose name only starts the same", () => {
    records(line(path.dirname(project)) + line(path.join(project, "sub")) + line(`${project}-2`));
    expect(workedInBefore(project, END, env)).toBe(false);
  });
  it("is not known from lines written later, or below one that was", () => {
    const later = "2026-12-20T12:00:00.000Z";
    records(line(project, later) + line(project));
    expect(workedInBefore(project, END, env)).toBe(false);
    records(line(project, 0) + line(project, null));
    expect(workedInBefore(project, END, env)).toBe(false);
  });
  it("is not known from a home that lies in the folder", () => {
    home = folderAt("disk", "project", "own");
    records(line(project));
    expect(workedInBefore(project, END, { OMEGA_HOME: home })).toBe(false);
    const link = path.join(root, "home-link");
    symlinkSync(home, link, "junction");
    expect(workedInBefore(project, END, { OMEGA_HOME: link })).toBe(false);
  });
  it("is not known from lines of the folder that a link in the home leads to", () => {
    const brought = path.join(folderAt("disk", "project", ".omega"), "trajectories.jsonl");
    writeFileSync(brought, line(project));
    symlinkSync(path.dirname(brought), path.join(home, "trajectories"), "junction");
    expect(workedInBefore(project, END, env)).toBe(false);
  });
  it("is not known without a home, without the folder, or without lines", () => {
    expect(workedInBefore(project, END, env)).toBe(false);
    expect(workedInBefore(project, END, { OMEGA_HOME: path.join(root, "none") })).toBe(false);
    records(line(path.join(root, "gone")));
    expect(workedInBefore(path.join(root, "gone"), END, env)).toBe(false);
  });
  it("is known from the first lines of a very long file", () => {
    truncateSync(records(line(project)), 200 * 1024 * 1024);
    expect(workedInBefore(project, END, env)).toBe(true);
  });
});
describe.skipIf(process.platform === "win32")("a folder in the person's own home", () => {
  /** The lines leave the name of the person out. */
  const recorded = (rest: string): string => `${root}~${rest}`;
  it.each([
    ["al", "/p"],
    ["Jo Müller", " Müller/p"],
  ])("is known when the home is that of %s", (name, rest) => {
    vi.mocked(homedir).mockReturnValue(folderAt("home", name));
    records(line(recorded(rest)));
    expect(workedInBefore(folderAt("home", name, "p"), END, env)).toBe(true);
    expect(workedInBefore(folderAt("home", name, "q"), END, env)).toBe(false);
  });
  it.skipIf(process.platform === "win32")("is known also beside a named pipe", () => {
    records(line(project), "trajectories", "users", "b.jsonl");
    execFileSync("mkfifo", [path.join(home, "trajectories", "users", "a.jsonl")]);
    execFileSync("mkfifo", [path.join(home, "trajectories", "trajectories.jsonl")]);
    expect(workedInBefore(project, END, env)).toBe(true);
    expect(workedInBefore(folderAt("disk", "other"), END, env)).toBe(false);
  });
  it("is looked for without reading each line of a file that does not name it", () => {
    const parse = vi.spyOn(JSON, "parse");
    records(line(`${project}-2`).repeat(1000));
    expect(workedInBefore(project, END, env)).toBe(false);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });
  it("is not known from a turn whose text names it", () => {
    records(
      `${JSON.stringify({ workspace: "/x", goal: JSON.stringify(project), timestamp: BEFORE })}\n`,
    );
    records(
      `${JSON.stringify({ workspace: "/x", goal: project, timestamp: BEFORE })}\n`,
      "trajectories",
      "users",
      "a.jsonl",
    );
    expect(workedInBefore(project, END, env)).toBe(false);
  });
  it("is not mistaken for the same folder of another person", () => {
    vi.mocked(homedir).mockReturnValue(folderAt("home", "al"));
    records(line(recorded("/p")));
    expect(workedInBefore(folderAt("home", "bo", "p"), END, env)).toBe(false);
  });
  it.each(["/", "home"])("is not known when the home is %s, above every person's", (above) => {
    vi.mocked(homedir).mockReturnValue(above === "/" ? above : folderAt(above));
    records(line(recorded("/p")));
    expect(workedInBefore(folderAt("home", "al", "p"), END, env)).toBe(false);
  });
});

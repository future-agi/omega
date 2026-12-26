import { readlinkSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { placeElsewhere } from "./other-computer.js";
import { lookForFarPlaces } from "./this-computer.js";

vi.mock("./other-computer.js", () => ({ placeElsewhere: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  readlinkSync: vi.fn(),
}));
const leads = vi.mocked(placeElsewhere);
const text = vi.mocked(readlinkSync);
const LINK = "C:\\work\\shop\\AGENTS.md";
beforeEach(() => {
  leads.mockReset();
  text.mockReset();
});

/** Where a link with this text leads, and what lies behind it. The real placeElsewhere gives a place in small letters. */
const placeOf = (
  written: string,
  behind: Readonly<Record<string, string>> = {},
): string | undefined => {
  text.mockReturnValue(written);
  leads.mockImplementation((at) => (at === LINK ? written.toLowerCase() : behind[at]));
  return lookForFarPlaces(() => ["Ubuntu", "Debian test", "docker-desktop"])(LINK, []);
};

it.each([
  "\\\\wsl$\\Ubuntu\\home\\me\\AGENTS.md",
  "\\\\wsl.localhost\\ubuntu\\home\\me\\AGENTS.md",
  "\\\\WSL.LOCALHOST\\Debian Test",
  "\\\\?\\UNC\\wsl$\\Ubuntu\\home",
  "//wsl$/Ubuntu/home",
  "\\\\wsl$\\Ubuntu\\mnt\\c\\notes",
  "\\\\localhost\\C$\\notes\\AGENTS.md",
  "\\\\localhost\\d$",
])("is on this computer: %s", (written) => {
  expect(placeOf(written)).toBeUndefined();
});

it.each([
  "\\\\server\\share\\AGENTS.md",
  "\\\\localho\u017Ft\\C$\\x", // a long s
  "\\\\w\u017Fl$\\docker-desktop\\x",
  "\\\\wsl.localho\u017Ft\\docker-desktop\\x",
  "\\\\wsl$\\doc\u212Aer-desktop\\x", // a Kelvin sign
  "\\\\localhost\\\u212A$\\x",
  "\\\\wsl$\\Arch\\home\\me", // not installed: Windows looks for it in the network
  "\\\\wsl$\\Ubuntu.\\x",
  "\\\\wsl$.example\\Ubuntu\\x",
  "\\\\wsl.localhost.example\\Ubuntu\\x",
  "\\\\wsl.localhost@8080\\Ubuntu\\x",
  "\\\\localhost\\share\\x",
  "\\\\localhost\\pipe\\x",
  "\\\\localhost\\ipc$\\x",
  "\\\\localhost.\\C$\\x",
  "\\\\localhost@8080\\C$\\x",
  "\\\\localhost.example\\C$\\x",
  "\\\\.\\UNC\\server\\C$\\x",
])("is another computer, or no file: %s", (written) => {
  expect(placeOf(written)).toBe(written.toLowerCase());
});

it("follows a drive of this computer to where a link on it leads", () => {
  const far = "\\\\server\\share\\x";
  expect(placeOf("\\\\localhost\\C$\\a\\b", { "C:\\a\\b": far })).toBe(far);
  expect(placeOf("\\\\wsl$\\Ubuntu\\mnt\\d\\a", { "D:\\a": far })).toBe(far);
  expect(placeOf("\\\\wsl$\\Ubuntu\\x\\..\\mnt\\d\\a", { "D:\\a": far })).toBe(far);
  // One more link by such a name: that is asked about.
  expect(placeOf("\\\\localhost\\C$\\a", { "C:\\a": "\\\\localhost\\d$\\b" })).toBe(
    "\\\\localhost\\d$\\b",
  );
});

it("asks about a place behind another link, whose text nobody sees here", () => {
  leads.mockReturnValue("\\\\wsl$\\ubuntu\\x");
  text.mockImplementation(() => {
    throw new Error("EINVAL");
  });
  expect(lookForFarPlaces(() => ["Ubuntu"])(LINK, [])).toBe("\\\\wsl$\\ubuntu\\x");
});

it("reads the list of Linuxes once for a folder, and only when a link names one", () => {
  const installed = vi.fn(() => ["Ubuntu"]);
  const placeIn = lookForFarPlaces(installed);
  leads.mockReturnValue(undefined);
  expect(placeIn(LINK, [])).toBeUndefined();
  leads.mockReturnValue("\\\\server\\share");
  text.mockReturnValue("\\\\server\\share");
  placeIn(LINK, []);
  expect(installed).not.toHaveBeenCalled();
  text.mockReturnValue("\\\\wsl$\\ubuntu\\x");
  for (let link = 0; link < 1_000; link += 1) expect(placeIn(LINK, [])).toBeUndefined();
  expect(installed).toHaveBeenCalledTimes(1);
});

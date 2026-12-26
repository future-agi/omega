/**
 * Links that are written like a way to another computer and lead to a place on this one. Windows shows a Linux of WSL as
 * `\\wsl$\<name>` or `\\wsl.localhost\<name>`, and a drive also as `\\localhost\C$`. Whoever keeps files there is asked nothing.
 *
 * Any other name goes out into the network, and Windows signs in there with the name of the person. So only the text of the link
 * itself counts, as it stands, in plain ASCII: a long s or a Kelvin sign becomes an s or a k as soon as somebody makes it small,
 * but not for Windows. A share of localhost, a pipe, a Linux that Windows does not list, and a link behind a link are asked about.
 * (The list can keep a Linux after WSL itself is gone. Then Windows looks for a name that the person once had.)
 */
import { readlinkSync } from "node:fs";
import path from "node:path";
import { regExpExec } from "../own-fields.js";
import { spawnSync } from "../own-programs.js";
import { placeElsewhere } from "./other-computer.js";

// Without the flag `u`: with it, `i` takes the two signs above for ASCII letters.
const HERE =
  /^\\\\(?:[?.]\\UNC\\)?(?:localhost\\([a-z])\$(?:\\(.*))?|wsl(?:\$|\.localhost)\\([ -~]+?)(?:\\(?:mnt\\([a-z])(?:\\(.*))?|.*))?)$/is;

type PlaceOf = (target: string, opened: readonly string[]) => string | undefined;

/** {@link placeElsewhere} without the names of this computer. For one look at a folder: the list of Linuxes is read once. */
export function lookForFarPlaces(installed: () => readonly string[] = installedLinuxes): PlaceOf {
  let known: readonly string[] | undefined;
  return (target, opened) => {
    const place = placeElsewhere(target, opened);
    const text = place === undefined ? undefined : textOfLink(target);
    if (text === undefined) return place;
    const found = regExpExec(HERE, path.win32.normalize(text));
    if (found === null) return place;
    const [, drive, rest = "", linux, mounted, restOfMounted = ""] = found;
    if (linux !== undefined) {
      known ??= installed().map((name) => name.toLowerCase());
      if (!known.includes(linux.toLowerCase())) return place;
    }
    // A drive is looked at by its letter: a link on that way can still lead to another computer.
    const letter = drive ?? mounted;
    if (letter === undefined) return undefined;
    return placeElsewhere(
      `${letter.toUpperCase()}:\\${drive === undefined ? restOfMounted : rest}`,
      opened,
    );
  };
}

function textOfLink(target: string): string | undefined {
  try {
    return readlinkSync(target);
  } catch {
    return undefined; // `target` lies behind a link and is none itself
  }
}

/** The names of the Linuxes that WSL has installed for this person, as Windows keeps them. No path is asked about. */
function installedLinuxes(): readonly string[] {
  const reg = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "reg.exe");
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss";
  const { stdout } = spawnSync(reg, ["query", key, "/s", "/v", "DistributionName"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  const names = /^\s+DistributionName\s+REG_SZ\s+([ -~]+?)\s*$/gmu;
  return [...(stdout ?? "").matchAll(names)].map(([, name]) => name!);
}

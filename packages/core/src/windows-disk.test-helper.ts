/**
 * A Windows disk for tests on any system: `C:\` is a temporary folder, and every question about a path on another computer
 * (or a device) is noted in `asked` and answered as for one that does not exist.
 */
import { createRequire } from "node:module";
import { tmpdir } from "node:os";

// Not imported: a test replaces those modules by this one's.
const load = createRequire(import.meta.url);
const realFs = load("node:fs") as typeof import("node:fs");
const hostPath = load("node:path") as typeof import("node:path");

/** The questions a check asked about paths on other computers. */
export const asked: string[] = [];

/** The folder that stands for `C:\`. */
export const drive = realFs.realpathSync.native(
  realFs.mkdtempSync(hostPath.join(tmpdir(), "windows-disk-")),
);

/** Other names of `C:\`. */
export const harddisk = "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\";
export const volume = "\\\\?\\Volume{0a1b2c3d-0000-1111-2222-333344445555}\\";

const toHost = (name: string, value: unknown): unknown => {
  if (typeof value !== "string" || value.startsWith(drive)) return value;
  const disk = [volume, harddisk].find((name) => value.replaceAll("/", "\\").startsWith(name));
  if (disk !== undefined) return hostPath.join(drive, ...value.slice(disk.length).split(/[\\/]+/));
  if (/^[\\/]{2}(?![\\/])/.test(value)) {
    asked.push(`${name} ${value}`);
    throw Object.assign(new Error(`ENOENT: ${name} ${value}`), { code: "ENOENT" });
  }
  return hostPath.join(drive, ...value.replace(/^[A-Za-z]:/, "").split(/[\\/]+/));
};

const toWindows = (value: unknown): unknown =>
  typeof value === "string" && value.startsWith(drive)
    ? `C:\\${value
        .slice(drive.length + 1)
        .split(hostPath.sep)
        .join("\\")}`
    : value;

type Call = (...args: unknown[]) => unknown;

/** `module` (`node:fs` or its promises) on that disk. */
export function onWindowsDisk(module: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const promises = !("readFileSync" in module);
  for (const [name, value] of Object.entries(module)) {
    if (typeof value !== "function" || /^[A-Z]|Stream/.test(name)) {
      out[name] = value;
      continue;
    }
    const wrap =
      (call: Call): Call =>
      (first, ...rest) => {
        let place: unknown;
        try {
          place = toHost(name, first);
        } catch (error) {
          if (promises) return Promise.reject(error);
          throw error;
        }
        const answer = call(place, ...rest);
        return answer instanceof Promise ? answer.then(toWindows) : toWindows(answer);
      };
    const wrapped = Object.assign(wrap(value as Call), value);
    if ("native" in value) wrapped.native = wrap(value.native as Call) as never;
    out[name] = wrapped;
  }
  if ("promises" in module) out["promises"] = onWindowsDisk(module.promises as object);
  out["default"] = out;
  return out;
}

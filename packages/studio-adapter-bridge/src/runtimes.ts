// Explicit bridge.command launcher; project imports happen only in the Python child.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// OMEGA_BRIDGE_SERDE_RESTRICTED is the host's own decision on checkpointer.serde (always "0" or "1"; the child refuses a start without it), so it passes through too.
// OMEGA_BRIDGE_POSTGRES_URI_PATH is the host's hand-off of the child's own database role (a path, never the URI); the host's admin and key paths stay out.
const controls = new Set(["OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_TOKEN", "OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_PROTOCOL", "OMEGA_BRIDGE_DEBUG_PORT", "OMEGA_BRIDGE_DEBUG_WAIT", "OMEGA_BRIDGE_POSTGRES_URI_PATH", "OMEGA_BRIDGE_SERDE_RESTRICTED"]);
const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => !(value === "omega" && name.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH") &&
  !/^(PYTHON|FI_)/i.test(name) && (!/^OMEGA_/i.test(name) || controls.has(name))));
const venv = path.join(process.cwd(), ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const child = spawn(existsSync(venv) ? venv : "python3", [
  "-I", "-B", fileURLToPath(new URL("./omega_bridge/bootstrap.py", import.meta.url)), ...process.argv.slice(2)
], { env, stdio: "inherit", shell: false });
child.once("error", () => {
  process.stderr.write("Python callable interpreter could not start\n");
  process.exitCode = 1;
});
let killTimer: ReturnType<typeof setTimeout> | undefined;
child.once("exit", (code) => { clearTimeout(killTimer); process.exitCode = code ?? 1; });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
  child.kill(signal);
  // Reap Python before the supervisor's 3 s process-group deadline, even if Python ignores TERM.
  if (process.platform !== "win32" && killTimer === undefined) {
    killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
  }
});
process.once("exit", () => { if (child.exitCode === null) child.kill("SIGKILL"); });

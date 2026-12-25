// RC walk 3, step R6: what `omega serve` prints once it listens. The header names the entries, the Token line names
// the file and how to send it, and the block ends with the next command to run and a check, both runnable as printed:
// the entry is the first one the server can run (no load error, an app to run it with), and they are printed only
// for a URL this CLI may call over plain HTTP (loopback) and a token file that holds the token itself.
import type { AgentServerHandle, ServeToken } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { serveStartLines } from "./serve-command.js";

const TOKEN = "t".repeat(43);
const runnable = (id: string, kind = "workflow") => ({ id, kind, label: id, body: { agents: [], tools: [], fixture: {} } });
const ENTRIES = [
  { id: "broken", kind: "workflow", label: "broken", body: undefined, loadError: { code: "module_failed", message: "Cannot find module './x'", hint: null } },
  { id: "plain", kind: "agent", label: "plain", body: { agents: [], tools: [] } },
  runnable("workflow"), runnable("agent", "agent")
];

function handle(host: string, port: number, entries: readonly object[] = ENTRIES): AgentServerHandle {
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  return { host, port, url, project: { name: "demo", entries }, storePath: "/w/runs.sqlite", studioPage: false, allowedOrigins: [] } as unknown as AgentServerHandle;
}

const created: ServeToken = { digest: `sha256:${"0".repeat(64)}`, token: TOKEN, source: "created", file: "/w/studio.token" };

describe("omega serve's start lines (RC walk 3 R6)", () => {
  it("R6 names the entries in the header, names the token file, and ends with Next and Check it for the first runnable entry", () => {
    const lines = serveStartLines(handle("127.0.0.1", 48731), created);
    expect(lines[0]).toBe("Omega agent server: demo, 4 entries (broken, plain, workflow, agent; 1 with a load error)");
    expect(lines).toContain("  Token   /w/studio.token (created, readable only by you; send its contents as Authorization: Bearer)");
    expect(lines.some((line) => line.startsWith("  Auth "))).toBe(false);
    expect([lines.at(-2), lines.at(-1)]).toEqual([
      "Next: omega runs create --entry workflow --input '\"hello\"' --server http://127.0.0.1:48731 --token-file /w/studio.token",
      "Check it: omega doctor --server http://127.0.0.1:48731 --token-file /w/studio.token"
    ]);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("R6 points Next at loopback when the server binds every address, and quotes a path with a space", () => {
    const lines = serveStartLines(handle("0.0.0.0", 8080), { ...created, source: "file", file: "/w/my dir/studio.token" });
    expect(lines).toContain("  Token   /w/my dir/studio.token (send its contents as Authorization: Bearer)");
    expect(lines.at(-1)).toBe("Check it: omega doctor --server http://127.0.0.1:8080 --token-file '/w/my dir/studio.token'");
  });

  it("R6 prints no Next lines for a non-loopback address, where runs create refuses plain HTTP, and still names the entries", () => {
    const lines = serveStartLines(handle("10.0.0.5", 8080, [runnable("support", "agent")]), created);
    expect(lines[0]).toBe("Omega agent server: demo, 1 entry (support)");
    expect(lines.some((line) => line.startsWith("Next:") || line.startsWith("Check it:"))).toBe(false);
  });

  it("R6 keeps the Bearer wording for a token from OMEGA_SERVE_TOKEN, and Next names a file to put it in", () => {
    const lines = serveStartLines(handle("127.0.0.1", 8080), { digest: created.digest, token: TOKEN, source: "env" });
    expect(lines).toContain("  Token   Authorization: Bearer <the token in OMEGA_SERVE_TOKEN>");
    expect(lines.at(-1)).toBe("Check it: omega doctor --server http://127.0.0.1:8080 --token-file <file with the token>");
  });

  it("R6 prints no Next lines when the server holds only the token's digest (the token is not on this machine)", () => {
    const lines = serveStartLines(handle("127.0.0.1", 8080), { digest: created.digest, source: "file", file: "/w/digest" });
    expect(lines).toContain("  Token   Authorization: Bearer <the token whose digest is in /w/digest>");
    expect(lines.some((line) => line.startsWith("Next:") || line.startsWith("Check it:"))).toBe(false);
  });

  it("says of an entry that did not load what is wrong and what to do", () => {
    const refused = { ...ENTRIES[0]!, id: "tutor", loadError: { code: "env_unreadable", message: "A key is listed without its address.", hint: "Give the address too." } };
    const lines = serveStartLines(handle("127.0.0.1", 8080, [ENTRIES[0]!, refused]), created);
    expect(lines).toContain("  ! broken: Cannot find module './x'");
    expect(lines).toContain("  ! tutor: A key is listed without its address. Give the address too.");
  });

  it("ends the reason before the step, and says that the server reads the project only when it starts", () => {
    const again = "  omega serve reads the project when it starts. After a correction, start it again.";
    const refused = { ...ENTRIES[0]!, id: "tutor", loadError: { code: "module_failed", message: "KeyError: 'topic' (tutor.py:4)", hint: "Correct line 4 of tutor.py and save the file." } };
    const lines = serveStartLines(handle("127.0.0.1", 8080, [refused]), created);
    const at = lines.indexOf("  ! tutor: KeyError: 'topic' (tutor.py:4). Correct line 4 of tutor.py and save the file.");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe(again);
    expect(serveStartLines(handle("127.0.0.1", 8080, [runnable("support", "agent")]), created)).not.toContain(again);
  });

  it("R6 prints Check it but no runs create line when no entry can run", () => {
    const lines = serveStartLines(handle("127.0.0.1", 8080, ENTRIES.filter((entry) => entry.id === "broken" || entry.id === "plain")), created);
    expect(lines.some((line) => line.startsWith("Next:"))).toBe(false);
    expect(lines.at(-1)).toBe("Check it: omega doctor --server http://127.0.0.1:8080 --token-file /w/studio.token");
  });
});

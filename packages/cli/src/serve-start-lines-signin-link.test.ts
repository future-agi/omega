// `omega serve` on loopback prints the way the dev link signs in: on a terminal a link with the token in its fragment
// (the browser does not send it), off a terminal a command that reads the token file. Other addresses and a token from
// OMEGA_SERVE_TOKEN keep the paste line.
import { describe, expect, it } from "vitest";
import { serveStartLines } from "./serve-command.js";

type Handle = Parameters<typeof serveStartLines>[0];
type Token = Parameters<typeof serveStartLines>[1];

const SECRET = "synthetic-serve-token-signin-0000000000000";
const token = { source: "file", file: "/tmp/demo/serve-token", token: SECRET } as unknown as Token;
const handle = (host: string, extra: object = {}): Handle => ({
  project: { name: "demo", entries: [{ id: "desk" }] }, host, port: 48731, url: `http://${host}:48731`,
  storePath: "/tmp/demo/runs.sqlite", studioPage: true, allowedOrigins: [], ...extra
}) as unknown as Handle;
const studio = (lines: string[]) => lines.filter((line) => line.startsWith("  Studio") || line.startsWith("  Sign in"));

describe("omega serve sign-in link", () => {
  it("prints a link with the token in the fragment on a terminal", () => {
    const out = studio(serveStartLines(handle("127.0.0.1"), token, true));
    expect(out).toEqual([`  Studio  http://127.0.0.1:48731/#t=${SECRET}  (opens signed in; the token stays in the fragment, which the browser does not send)`]);
  });

  it("prints a command that reads the token file, not the token, off a terminal", () => {
    const lines = serveStartLines(handle("127.0.0.1"), token, false);
    expect(studio(lines)).toEqual([
      "  Studio  http://127.0.0.1:48731/  (paste it when the page asks for the server token)",
      '  Sign in echo "http://127.0.0.1:48731/#t=$(cat /tmp/demo/serve-token)"  (prints a link that opens signed in)'
    ]);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("keeps the paste line on a non-loopback address or with allowed origins", () => {
    expect(studio(serveStartLines(handle("10.1.2.3"), token, true))).toEqual(["  Studio  http://10.1.2.3:48731/  (paste it when the page asks for the server token)"]);
    expect(studio(serveStartLines(handle("127.0.0.1", { allowedOrigins: ["https://x.example"] }), token, true)).join("")).not.toContain(SECRET);
  });

  it("keeps the paste line for a token from OMEGA_SERVE_TOKEN, even on a terminal", () => {
    const env = { source: "env", token: SECRET } as unknown as Token;
    expect(studio(serveStartLines(handle("127.0.0.1"), env, true))).toEqual(["  Studio  http://127.0.0.1:48731/  (paste it when the page asks for the server token)"]);
  });

  it("promises no link that opens signed in where the project has its own sign-in: the token opens nothing there", () => {
    for (const [host, terminal] of [["127.0.0.1", true], ["127.0.0.1", false], ["10.1.2.3", true]] as const) {
      const lines = serveStartLines(handle(host, { projectAuthentication: true }), token, terminal);
      expect(studio(lines)).toEqual([`  Studio  http://${host}:48731/  (each person signs in with their own access key)`]);
      expect(lines.join("\n")).not.toContain(SECRET);
      expect(lines.join("\n")).not.toMatch(/opens signed in|asks for the server token/);
    }
  });

  it("quotes a token file path the shell would split", () => {
    const spaced = { source: "file", file: "/tmp/my dir/serve token", token: SECRET } as unknown as Token;
    expect(studio(serveStartLines(handle("127.0.0.1"), spaced, false))[1]).toBe(
      `  Sign in echo "http://127.0.0.1:48731/#t=$(cat '/tmp/my dir/serve token')"  (prints a link that opens signed in)`);
  });
});

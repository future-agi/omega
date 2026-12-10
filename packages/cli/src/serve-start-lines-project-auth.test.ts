// `omega serve`'s banner on a project with its own authentication says what to send (the bearer plus a user credential in
// x-omega-project-authorization), that --token-file alone identifies no user, and its Next command names the option that
// sends the credential; without project authentication it keeps its Token line and its bearer-only Next command.
import { describe, expect, it } from "vitest";
import { serveStartLines } from "./serve-command.js";

type Handle = Parameters<typeof serveStartLines>[0];
type Token = Parameters<typeof serveStartLines>[1];

const token = { source: "created", file: "/tmp/demo/studio.token", token: "synthetic-serve-token-projectauth-000000000" } as unknown as Token;
const handle = (extra: object = {}): Handle => ({
  project: { name: "demo", entries: [{ id: "triage" }] }, host: "127.0.0.1", port: 48731, url: "http://127.0.0.1:48731",
  storePath: "/tmp/demo/runs.sqlite", studioPage: true, allowedOrigins: [], ...extra
}) as unknown as Handle;
const auth = (h: Handle) => serveStartLines(h, token).filter((line) => line.startsWith("  Auth"));

describe("omega serve banner with project authentication", () => {
  it("says to send the bearer plus a user credential, and that --token-file alone identifies no user", () => {
    expect(auth(handle({ projectAuthentication: true }))).toEqual([
      "  Auth    with project authentication, send Authorization: Bearer <token> plus an x-omega-project-authorization user credential; --token-file alone identifies no user"
    ]);
  });

  it("suggests a Next command that sends the user credential with --project-auth-file", () => {
    const fixture = { body: { fixture: {} } };
    const next = (h: Handle) => serveStartLines(h, token).filter((line) => line.startsWith("Next:"));
    expect(next(handle({ projectAuthentication: true, project: { name: "demo", entries: [{ id: "triage", ...fixture }] } }))).toEqual([
      "Next: omega runs create --entry triage --input '\"hello\"' --server http://127.0.0.1:48731 --token-file /tmp/demo/studio.token --project-auth-file <file with a user credential>"
    ]);
    expect(next(handle({ project: { name: "demo", entries: [{ id: "triage", ...fixture }] } }))).toEqual([
      "Next: omega runs create --entry triage --input '\"hello\"' --server http://127.0.0.1:48731 --token-file /tmp/demo/studio.token"
    ]);
  });

  it("prints no Auth line without project authentication", () => {
    expect(auth(handle())).toEqual([]);
  });
});

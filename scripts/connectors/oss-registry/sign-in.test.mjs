/**
 * Whether a recipe may offer an OAuth sign-in, from the server's OAuth record and its vendor's
 * statements: only a client the user registers with the vendor, with PKCE and both endpoints
 * recorded, at an authorize endpoint whose vendor documents what the CLI sends (vendor-oauth.mjs), is
 * one `omega mcp login` can sign in with. Every other record yields its reason and no setup note.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { OAUTH_REDIRECT_URI, oauthSignIn, oauthSignInGap } from "./sign-in.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

const RECORD = Object.freeze({
  authorizeUrl: "https://auth.example/authorize",
  tokenUrl: "https://auth.example/token",
  registration: ["preregistered"],
  pkce: true,
  scopes: ["read", "write"]
});
const record = (changes) => ({ ...RECORD, ...changes });
const said = (value) => ({ value, source: "https://auth.example/docs/oauth", quote: "crafted for this test" });
/** Crafted statements: auth.example documents everything the CLI sends. */
const STATED = readVendorOAuth({
  oauthEndpoints: [
    { authorizeUrl: RECORD.authorizeUrl, checked: "2026-10-21", scopeSeparator: said(" "), loopbackRedirect: said(true), publicClient: said(true) }
  ]
});

test("the redirect is one exact loopback URL on the CLI's own listen host", () => {
  const url = new URL(OAUTH_REDIRECT_URI);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1", "packages/cli/src/chat/mcp-oauth.ts listens on 127.0.0.1");
  assert.ok(Number(url.port) > 1023 && Number(url.port) < 65536, "a fixed unprivileged port");
  assert.equal(url.pathname, "/callback");
});

test("a pre-registered client with PKCE and both endpoints, whose vendor documents what the CLI sends, is one the CLI can sign in with", () => {
  assert.equal(oauthSignInGap(RECORD, STATED), undefined);
  assert.equal(oauthSignInGap(record({ registration: ["preregistered", "cimd", "dcr"] }), STATED), undefined);
  const { setupNote, gap } = oauthSignIn("acme", "https://mcp.acme.example/mcp", { oauth2: RECORD }, STATED);
  assert.equal(gap, undefined);
  assert.equal(
    setupNote,
    "sign-in uses an OAuth app you register with the vendor as a public client: PKCE on, no client secret (the CLI sends none), " +
      `redirect URL \`${OAUTH_REDIRECT_URI}\`. Add its client id with \`omega mcp add acme --url https://mcp.acme.example/mcp ` +
      "--oauth-authorize https://auth.example/authorize --oauth-token https://auth.example/token --oauth-client-id <your client id> " +
      `--oauth-redirect ${OAUTH_REDIRECT_URI} --oauth-scope read --oauth-scope write\`, then run \`omega mcp login acme\``
  );
});

test("a vendor approval program the record names is stated first", () => {
  const auth = { oauth2: RECORD, clientApproval: { required: true, program: "Acme Marketplace listing" } };
  assert.match(oauthSignIn("acme", "https://mcp.acme.example/mcp", auth, STATED).setupNote, /^the vendor must approve the app first \(Acme Marketplace listing\); sign-in uses /);
  const optional = { oauth2: RECORD, clientApproval: { required: false, program: "Acme Marketplace listing" } };
  assert.match(oauthSignIn("acme", "https://mcp.acme.example/mcp", optional, STATED).setupNote, /^sign-in uses /);
});

test("a record the CLI could sign in with gets no setup note when its vendor documents nothing about what the CLI sends", () => {
  const gap =
    "Omega has no statement from its vendor that its OAuth sign-in accepts what `omega mcp login` sends: scopes space-separated, " +
    `the loopback redirect URL \`${OAUTH_REDIRECT_URI}\` and a client with no secret`;
  assert.equal(oauthSignInGap(RECORD), gap, "no statements at all");
  assert.equal(oauthSignInGap(RECORD, new Map()), gap);
  const signIn = oauthSignIn("acme", "https://mcp.acme.example/mcp", { oauth2: RECORD });
  assert.deepEqual(signIn, { gap });
  // The record's own gaps come first: they hold whatever its vendor documents.
  assert.match(oauthSignInGap(record({ pkce: false }), STATED), /does not use PKCE/);
});

test("an OAuth record that accepts only self-registered clients gets no setup note, and the reason, scoped to that record, names how", () => {
  const cases = [
    [["cimd", "dcr"], "a client ID metadata document or dynamic client registration"],
    [["dcr"], "dynamic client registration"],
    [["cimd"], "a client ID metadata document"]
  ];
  for (const [registration, ways] of cases) {
    const signIn = oauthSignIn("acme", "https://mcp.acme.example/mcp", { oauth2: record({ registration }) });
    assert.equal(signIn.setupNote, undefined, registration.join(","));
    assert.equal(
      signIn.gap,
      `its OAuth sign-in accepts only a client that registers itself with the server (${ways}), and \`omega mcp login\` signs in only with a client id you register with the vendor`
    );
    // The reason speaks for this OAuth record, never for the server: it may also take a key (server-records.mjs).
    assert.doesNotMatch(signIn.gap, /server accepts sign-in only/, registration.join(","));
  }
});

test("a record that does not say it accepts a pre-registered client is not read as accepting one", () => {
  const expected = "the catalog does not record that its server accepts a client you register with the vendor, the only kind `omega mcp login` signs in with";
  assert.equal(oauthSignInGap(record({ registration: [] })), expected);
  const { registration: _drop, ...noRegistration } = RECORD;
  assert.equal(oauthSignInGap(noRegistration), expected);
  assert.equal(oauthSignInGap(undefined), "the catalog records no OAuth details for its server, so a recipe cannot say how to sign in");
  assert.equal(oauthSignInGap(null), "the catalog records no OAuth details for its server, so a recipe cannot say how to sign in");
});

test("a pre-registered client without PKCE needs a client secret, which the CLI never sends", () => {
  const reason = "its sign-in does not use PKCE, so it needs a client secret, and `omega mcp login` sends none";
  assert.equal(oauthSignInGap(record({ pkce: false })), reason);
  const { pkce: _drop, ...noPkce } = RECORD;
  assert.equal(oauthSignInGap(noPkce), reason, "an absent pkce is not read as true");
});

test("a record without both endpoints gets no command with a placeholder endpoint", () => {
  const { tokenUrl: _drop, ...noToken } = RECORD;
  assert.equal(oauthSignInGap(noToken), "the catalog does not record its authorize and token endpoints");
  assert.equal(oauthSignIn("acme", "https://mcp.acme.example/mcp", { oauth2: noToken }).setupNote, undefined);
});

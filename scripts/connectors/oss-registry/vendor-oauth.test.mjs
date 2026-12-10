/**
 * The vendor statements an OAuth sign-in needs (vendor-oauth.mjs). An earlier Linear
 * recipe stated a sign-in whose scopes the CLI joins with a space while Linear's authorize endpoint
 * takes them comma-separated. The bundle records no separator, so the fact now comes from the
 * vendor's own docs, kept in overlay.json, and a missing statement withholds the sign-in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readOverlay } from "./generate.mjs";
import { REPO_ROOT } from "./inputs.mjs";
import { CLI_SCOPE_SEPARATOR, OAUTH_REDIRECT_URI, readVendorOAuth, vendorOAuthGap } from "./vendor-oauth.mjs";

const AUTHORIZE = "https://auth.example/authorize";
const said = (value) => ({ value, source: "https://auth.example/docs", quote: "crafted for this test" });
const stated = (facts) => readVendorOAuth({ oauthEndpoints: [{ authorizeUrl: AUTHORIZE, checked: "2026-10-21", ...facts }] });
const ALL = { scopeSeparator: said(" "), loopbackRedirect: said(true), publicClient: said(true) };
const oauth2 = (scopes) => ({ authorizeUrl: AUTHORIZE, scopes });
const COMMA = "its authorize endpoint takes scopes comma-separated, and `omega mcp login` sends them space-separated";
const unknown = (list) => `Omega has no statement from its vendor that its OAuth sign-in accepts what \`omega mcp login\` sends: ${list}`;

test("the module states what packages/cli/src/chat/mcp-oauth.ts sends: space-joined scopes, no client secret, a loopback listener", () => {
  const cli = readFileSync(path.join(REPO_ROOT, "packages", "cli", "src", "chat", "mcp-oauth.ts"), "utf8");
  assert.equal(CLI_SCOPE_SEPARATOR, " ");
  assert.ok(cli.includes('url.searchParams.set("scope", provider.scopes.join(" "));'), "buildMcpAuthorizeUrl joins scopes with one space; if it changes, revisit FACTS.scopeSeparator");
  const exchange = cli.slice(cli.indexOf("async function exchangeCode"), cli.indexOf("async function exchangeCode") + 900);
  assert.ok(exchange.includes("code_verifier: opts.verifier"), "the token request is a PKCE request");
  assert.doesNotMatch(exchange, /client_secret/, "the token request sends no client secret; if it does, revisit FACTS.publicClient");
  assert.ok(cli.includes('const host = options.host ?? "127.0.0.1";'), "the CLI listens on the loopback host OAUTH_REDIRECT_URI names");
  assert.equal(new URL(OAUTH_REDIRECT_URI).hostname, "127.0.0.1");
});

test("a vendor that documents comma-separated scopes refuses a sign-in with two scopes or more; one scope needs no separator", () => {
  const comma = stated({ ...ALL, scopeSeparator: said(",") });
  assert.equal(vendorOAuthGap(oauth2(["read", "write"]), comma), COMMA);
  assert.equal(vendorOAuthGap(oauth2(["read"]), comma), undefined, "one scope is the same either way");
  assert.equal(vendorOAuthGap(oauth2([]), comma), undefined);
  assert.equal(vendorOAuthGap({ authorizeUrl: AUTHORIZE }, comma), undefined, "no scopes recorded");
  assert.equal(vendorOAuthGap(oauth2(["read", "write"]), stated(ALL)), undefined, "space-separated is what the CLI sends");
});

test("a fact the vendor does not document is a gap, never a pass", () => {
  assert.equal(vendorOAuthGap(oauth2(["a", "b"]), stated({ loopbackRedirect: said(true), publicClient: said(true) })), unknown("scopes space-separated"));
  assert.equal(vendorOAuthGap(oauth2(["a"]), stated({ scopeSeparator: said(" "), publicClient: said(true) })), unknown(`the loopback redirect URL \`${OAUTH_REDIRECT_URI}\``));
  assert.equal(vendorOAuthGap(oauth2(["a"]), stated({ loopbackRedirect: said(true) })), unknown("a client with no secret"));
  assert.equal(
    vendorOAuthGap(oauth2(["a", "b"])),
    unknown(`scopes space-separated, the loopback redirect URL \`${OAUTH_REDIRECT_URI}\` and a client with no secret`),
    "no statements at all"
  );
  assert.equal(vendorOAuthGap({ authorizeUrl: "https://other.example/authorize", scopes: ["a"] }, stated(ALL)), unknown(`the loopback redirect URL \`${OAUTH_REDIRECT_URI}\` and a client with no secret`), "statements are per authorize URL");
});

test("what the vendor documents against the CLI is the reason, ahead of what it does not document", () => {
  assert.equal(vendorOAuthGap(oauth2(["a", "b"]), stated({ scopeSeparator: said(",") })), COMMA);
  assert.equal(
    vendorOAuthGap(oauth2(["a"]), stated({ loopbackRedirect: said(false) })),
    `the OAuth apps you register with its vendor refuse a loopback redirect URL, and \`omega mcp login\` redirects to \`${OAUTH_REDIRECT_URI}\``
  );
  assert.equal(vendorOAuthGap(oauth2(["a"]), stated({ ...ALL, publicClient: said(false) })), "its token endpoint needs a client secret, and `omega mcp login` sends none");
  assert.equal(
    vendorOAuthGap(oauth2(["a", "b"]), stated({ scopeSeparator: said(","), loopbackRedirect: said(true), publicClient: said(false) })),
    `${COMMA}; its token endpoint needs a client secret, and \`omega mcp login\` sends none`
  );
});

test("a statement needs an https authorize URL listed once, a known fact with a valid value, an https source, the vendor's words and the date read", () => {
  const entry = { authorizeUrl: AUTHORIZE, checked: "2026-10-21", ...ALL };
  const refuses = (oauthEndpoints, pattern) => assert.throws(() => readVendorOAuth({ oauthEndpoints }), pattern);
  refuses([{ ...entry, authorizeUrl: "http://auth.example/authorize" }], /authorizeUrl must be an https URL/);
  refuses([entry, entry], /listed twice/);
  refuses([{ ...entry, scopeDelimiter: said(" ") }], /scopeDelimiter is not one of scopeSeparator, loopbackRedirect, publicClient/);
  refuses([{ ...entry, scopeSeparator: said(";") }], /scopeSeparator has value ";"/);
  refuses([{ ...entry, loopbackRedirect: said("yes") }], /loopbackRedirect has value "yes"/);
  refuses([{ ...entry, publicClient: { value: true, quote: "q" } }], /publicClient needs an https source/);
  refuses([{ ...entry, publicClient: { value: true, source: "http://auth.example/docs", quote: "q" } }], /publicClient needs an https source/);
  refuses([{ ...entry, publicClient: { value: true, source: "https://auth.example/docs", quote: " " } }], /publicClient needs the vendor's words in quote/);
  refuses([{ ...entry, checked: "yesterday" }], /checked must be the date the source was read/);
  assert.equal(readVendorOAuth({}).size, 0, "an overlay with no statements has none");
});

test("overlay.json: every statement is valid and names its vendor's documentation page", () => {
  const endpoints = readVendorOAuth(readOverlay());
  assert.deepEqual([...endpoints.keys()], [
    "https://airtable.com/oauth2/v1/authorize",
    "https://linear.app/oauth/authorize",
    "https://slack.com/oauth/v2_user/authorize",
    "https://app.close.com/oauth2/authorize/"
  ]);
  const docsHost = { "airtable.com": "airtable.com", "linear.app": "linear.app", "slack.com": "docs.slack.dev", "app.close.com": "developer.close.com" };
  for (const [url, entry] of endpoints) {
    for (const [name, fact] of Object.entries(entry)) {
      if (name === "authorizeUrl" || name === "checked") continue;
      assert.equal(new URL(fact.source).hostname, docsHost[new URL(url).hostname], `${url} ${name}: the vendor's own docs`);
    }
  }
  assert.equal(endpoints.get("https://linear.app/oauth/authorize").scopeSeparator.value, ",");
  assert.equal(endpoints.get("https://slack.com/oauth/v2_user/authorize").scopeSeparator.value, ",");
  assert.equal(endpoints.get("https://app.close.com/oauth2/authorize/").loopbackRedirect.value, false);
});

/** A chat and a run on Amazon Bedrock use the AWS profile that `omega login bedrock` saved. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { signInWithAwsProfile } from "./connect/aws-profile.js";
import { coreRouteProvider } from "./run-spec-file.js";

const home = mkdtempSync(path.join(tmpdir(), "omega-bedrock-profile-"));
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

it("signs the request with the keys of the saved profile, for its region", async () => {
  mkdirSync(path.join(home, ".aws"));
  writeFileSync(
    path.join(home, ".aws", "credentials"),
    "[default]\naws_access_key_id = id-of-default\naws_secret_access_key = fixture\n[work]\naws_access_key_id = id-of-work\naws_secret_access_key = fixture\n",
  );
  const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  const nothing = () => undefined;
  const signIn = { out: nothing, err: nothing, env, isTty: false, isHeadless: true };
  const run = async () => ({ code: 1 });
  expect(await signInWithAwsProfile({ ...signIn, run, profile: "work", region: "eu-west-1" })).toBe(
    0,
  );
  const asked: { readonly url: string; readonly signature: string }[] = [];
  const route = coreRouteProvider("bedrock", "amazon.nova-lite-v1:0", env, {
    maxRetries: 0,
    fetch: async (url, init) => {
      asked.push({
        url: String(url),
        signature: new Headers(init?.headers).get("authorization") ?? "",
      });
      return new Response("{}", { status: 400 });
    },
  });
  if (!("provider" in route)) throw new Error(route.reason);
  const request = { messages: [{ role: "user", content: "hi" }], tools: [] };
  await route.provider.generate(request as never).catch(nothing);
  expect(asked[0]?.url).toContain("eu-west-1");
  expect(asked[0]?.signature).toContain("Credential=id-of-work/");
});

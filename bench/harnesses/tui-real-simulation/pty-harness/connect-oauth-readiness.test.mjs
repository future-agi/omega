import assert from "node:assert/strict";
import test from "node:test";
import { readOpenAiOauthReadiness } from "./connect-oauth-readiness.mjs";

test("recognizes the redacted stored OpenAI OAuth readiness receipt without reading a token", () => {
  const secret = "oauth-secret-must-never-appear";
  const result = readOpenAiOauthReadiness({
    omegaBin: "omega-test",
    run(command, args, options) {
      assert.equal(command, "omega-test");
      assert.deepEqual(args, ["connect", "status", "--json"]);
      assert.equal(options.timeout, 30_000);
      assert.equal(options.maxBuffer, 8 * 1024 * 1024);
      return {
        status: 0,
        stdout: JSON.stringify({
          setupOnboarding: {
            credentials: {
              readyBackends: [{ backend: "openai", label: "openai (oauth, stored)", source: "stored" }],
              valuesPrinted: false,
            },
          },
          ignoredToken: secret,
        }),
        stderr: secret,
      };
    },
  });

  assert.deepEqual(result, {
    verified: true,
    status: "ready",
    vendor: "openai",
    mode: "oauth",
    source: "stored",
    valuesPrinted: false,
    check: "omega-connect-status-v1",
  });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret, "u"));
});

test("fails closed for an unsafe or malformed status receipt", () => {
  const unsafe = readOpenAiOauthReadiness({
    run: () => ({
      status: 0,
      stdout: JSON.stringify({
        setupOnboarding: {
          credentials: {
            readyBackends: [{ backend: "openai", label: "openai (oauth, stored)", source: "stored" }],
            valuesPrinted: true,
          },
        },
      }),
    }),
  });
  const malformed = readOpenAiOauthReadiness({ run: () => ({ status: 0, stdout: "not json" }) });

  assert.equal(unsafe.verified, false);
  assert.equal(unsafe.status, "missing");
  assert.equal(malformed.verified, false);
  assert.equal(malformed.status, "unavailable");
});

// A cron's webhook is refused with the reason of the server that refuses it, and each names a way on.
import { expect, it } from "vitest";
import { cronWebhookRefusal } from "./cron-webhook-refusal.js";
import { readServeRunEvents } from "./run-events/config.js";

it("names the setting that is missing or wrong, as the server read it", () => {
  const url = { OMEGA_RUN_EVENTS_URL: "https://events.example.com/v1" };
  const said = (env: NodeJS.ProcessEnv) => cronWebhookRefusal(readServeRunEvents({ ...env }).state);
  expect(said({ ...url })).toContain(
    "OMEGA_DEPLOY_REVISION is missing or is not a whole number from 1",
  );
  expect(said({ ...url, OMEGA_DEPLOY_REVISION: "0" })).toContain("OMEGA_DEPLOY_REVISION");
  expect(said({ ...url, OMEGA_DEPLOY_REVISION: "2", OMEGA_DEPLOY_ENV: "Not Valid" })).toContain(
    "OMEGA_DEPLOY_ENV",
  );
  expect(said({ ...url, OMEGA_RUN_SOURCE: "check" })).toContain("only checks a deployment");
  expect(said({})).toContain(
    "Set OMEGA_RUN_CALLBACK_ORIGINS, OMEGA_RUN_CALLBACK_SECRET_FILE and OMEGA_DEPLOY_REVISION and start omega serve again",
  );
  for (const state of [
    "dev",
    "off",
    "invalid_revision",
    "invalid_environment",
    "check_run",
    undefined,
  ] as const) {
    expect(cronWebhookRefusal(state)).toMatch(/or send the cron again with "webhook": null\.$/);
    expect(cronWebhookRefusal(state)).not.toContain("delivered by Future AGI");
  }
});

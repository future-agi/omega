import type { CliCommandUsage } from "./cli-option-table.js";

/**
 * The option table for `omega deployment check`, and the single source its help is rendered from.
 *
 * The hand-written help documented the capability, credential, secret and rollback flags but never
 * mentioned `--adapter`, even though declaring an adapter is what turns adapter readiness on: an
 * operator following only the documented surface got `missing_adapter` and exit 1, and the fix was
 * a flag the help did not contain (OMEGA-QA-024).
 */
export const DEPLOYMENT_CHECK_USAGE: CliCommandUsage = {
  command: "omega deployment check",
  summary: "Turn a deployment target into health and adapter-readiness evidence for a release record.",
  options: [
    {
      flag: "--target",
      value: "<deployment.json>",
      aliases: ["--deployment-target"],
      summary: "Target file. Use this OR --endpoint."
    },
    {
      flag: "--endpoint",
      value: "<url>",
      aliases: ["--deployment-endpoint", "--url"],
      summary: "Health endpoint to probe. Use this OR --target.",
      exampleValue: "http://127.0.0.1:8787/health"
    },
    {
      flag: "--adapter",
      value: "<adapterId>",
      aliases: ["--deployment-adapter"],
      summary: "Declare the deployment adapter. Adapter readiness is evaluated when it is present."
    },
    {
      flag: "--require-adapter-readiness",
      summary: "Evaluate adapter readiness even when no adapter is declared (fails with missing_adapter)."
    },
    { flag: "--health-url", value: "<url>", aliases: ["--deployment-health-url"], summary: "Health URL when it differs from the endpoint." },
    { flag: "--id", value: "<id>", aliases: ["--deployment-id"], summary: "Target id recorded in the evidence." },
    { flag: "--kind", value: "<local_server|docker|kubernetes|serverless|browser|telephony|custom>", aliases: ["--deployment-kind"], summary: "Target kind.", defaultValue: "local_server" },
    { flag: "--status", value: "<planned|ready|degraded|failed>", aliases: ["--deployment-status"], summary: "Declared target status.", defaultValue: "planned" },
    { flag: "--environment", value: "<name>", summary: "Environment label recorded on the target." },
    { flag: "--expected-status", value: "<code>", summary: "HTTP status the health probe must return." },
    { flag: "--expected-body-contains", value: "<text>", summary: "Substring the health body must contain." },
    { flag: "--required-capability", value: "<capability>", summary: "Repeatable capability the adapter must provide." },
    { flag: "--observed-capability", value: "<capability>", summary: "Repeatable capability the adapter was observed to provide." },
    { flag: "--credential-ref", value: "<ENV_NAME>", summary: "Repeatable credential reference the adapter requires." },
    { flag: "--resolved-credential-ref", value: "<ENV_NAME>", summary: "Repeatable credential reference that resolved." },
    { flag: "--secret-ref", value: "<ref>", summary: "Repeatable secret reference the adapter requires." },
    { flag: "--resolved-secret-ref", value: "<ref>", summary: "Repeatable secret reference that resolved." },
    { flag: "--rollback-ref", value: "<ref>", summary: "Rollback target recorded with the readiness evidence." },
    { flag: "--timeout-ms", value: "<ms>", summary: "Health-probe timeout." },
    { flag: "--out", value: "<path>", summary: "Write the evidence payload to a file." },
    { flag: "--json", summary: "Print the evidence payload as JSON." }
  ],
  notes: [
    "Exit codes: 0 the target is ready · 1 the health check or adapter readiness failed.",
    "Adapter readiness runs when --adapter is given, when the target file declares one, under --require-adapter-readiness,",
    "or when ANY readiness option is present: --required-capability, --observed-capability, --credential-ref,",
    "--resolved-credential-ref, --secret-ref, --resolved-secret-ref, --rollback-ref. Readiness always needs an",
    "adapter, so passing one of those without --adapter fails with missing_adapter."
  ]
};

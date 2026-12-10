/** Pure help text shared by the CLI wrapper and its explicit nested-help coverage. */
export function benchOfficialCampaignHelp(): string {
  return [
    "Usage:",
    "  omega bench official-campaign plan --stage 1|10|100|1000|10000 --campaign-id ID --manifest manifest.json --parity-proof parity.json --concurrency N --out plan.json [--previous-receipt receipt.json]",
    "  omega bench official-campaign run --plan plan.json --parity-proof parity.json [--previous-receipt receipt.json] [--execute --state state.json --receipt-out receipt.json --resume-dead-owner --omega-codex-oauth]",
    "  omega bench official-campaign unlock --state state.json --force",
    "",
    "run is no-spend by default. --omega-codex-oauth is loaded only for run --execute and requires acknowledged ToS plus an account-bound OpenAI OAuth credential."
  ].join("\n") + "\n";
}

/**
 * Keys that are known by their beginning, their length and their letters, whatever stands around them. Each row is one form that a
 * provider writes on all its keys; a form that ordinary text can have too is not here (Mailgun's `key-` and an md5, Cohere's 40
 * letters). Such a key is hidden only behind a name like `API_KEY=`.
 *
 * `start` is a piece that every key of the row has. {@link KEY_START} looks for all of them in one go, and a pattern runs only over a
 * text that has its piece.
 *
 * The same file stands in packages/core/src and in packages/memory/src/guards, so that none of it is a public export, and the Python
 * bridge has the same rows (`_KEY_STARTS` in sdks/python/omega_bridge/_secret_text.py); secret-key-starts.test.ts of core holds the
 * three together.
 */
export interface KeyStart {
  readonly start: string;
  /** Both languages read it: no named groups, no flags, no lookbehind of open length. */
  readonly pattern: string;
}

/** Without a digit or a capital it is a manual that speaks, with `your-personal-access-token` behind the beginning. */
const MADE = "(?=[a-z_-]{0,40}[A-Z0-9])";
const END = "(?![A-Za-z0-9])";

export const KEY_STARTS: readonly KeyStart[] = Object.freeze([
  // With a "-" in them these were only hidden in part. They stand first: the general form of `sk-` would take their beginning away.
  { start: "sk-ant-", pattern: `\\bsk-ant-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "sk-proj-", pattern: `\\bsk-proj-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "sk-svcacct-", pattern: `\\bsk-svcacct-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "sk-admin-", pattern: `\\bsk-admin-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "sk-or-", pattern: `\\bsk-or-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "sk-lf-", pattern: `\\bsk-lf-${MADE}[A-Za-z0-9_-]{20,}` },
  // Models and what agents use beside them: LangSmith, Perplexity, NVIDIA, Cerebras, Replicate, Firecrawl, ElevenLabs, Jina,
  // LlamaCloud, Mem0.
  { start: "lsv2_", pattern: `\\blsv2_(?:pt|sk)_[0-9a-f]{32}_[0-9a-f]{10}${END}` },
  { start: "pplx-", pattern: `\\bpplx-[A-Za-z0-9]{48}${END}` },
  { start: "nvapi-", pattern: "\\bnvapi-[A-Za-z0-9_-]{60,}" },
  { start: "csk-", pattern: `\\bcsk-[a-z0-9]{48}${END}` },
  { start: "r8_", pattern: `\\br8_[A-Za-z0-9]{37}${END}` },
  { start: "fc-", pattern: `\\bfc-[0-9a-f]{32}${END}` },
  { start: "sk_", pattern: `\\bsk_[0-9a-f]{48}${END}` },
  { start: "ls__", pattern: `\\bls__[0-9a-f]{32}${END}` },
  { start: "jina_", pattern: "\\bjina_[A-Za-z0-9_-]{60,}" },
  { start: "llx-", pattern: `\\bllx-[A-Za-z0-9]{48}${END}` },
  { start: "m0-", pattern: `\\bm0-[A-Za-z0-9]{40}${END}` },
  // Code, packages and containers: GitLab, npm, PyPI, Docker, Terraform, Heroku, Fly, DigitalOcean, Vault, Doppler, Tailscale.
  { start: "glpat-", pattern: `\\bglpat-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "gldt-", pattern: `\\bgldt-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "glrt-", pattern: `\\bglrt-${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "glptt-", pattern: `\\bglptt-[0-9a-f]{40}${END}` },
  { start: "glcbt-", pattern: `\\bglcbt-[A-Za-z0-9]{1,5}_[A-Za-z0-9_-]{20}${END}` },
  { start: "gloas-", pattern: `\\bgloas-[A-Za-z0-9_-]{64}${END}` },
  { start: "npm_", pattern: `\\bnpm_[A-Za-z0-9]{36}${END}` },
  { start: "pypi-AgEIcHlwaS5vcmc", pattern: "\\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}" },
  {
    start: "pypi-AgENdGVzdC5weXBpLm9yZw",
    pattern: "\\bpypi-AgENdGVzdC5weXBpLm9yZw[A-Za-z0-9_-]{50,}",
  },
  { start: "dckr_", pattern: `\\bdckr_(?:pat|oat)_${MADE}[A-Za-z0-9_-]{27,}` },
  { start: ".atlasv1.", pattern: "[A-Za-z0-9]{14}\\.atlasv1\\.[A-Za-z0-9_-]{60,}" },
  { start: "HRKU-AA", pattern: "\\bHRKU-AA[A-Za-z0-9_-]{58,}" },
  { start: "fo1_", pattern: `\\bfo1_${MADE}[A-Za-z0-9_-]{43,}` },
  { start: "fm1a_", pattern: "\\bfm1a_[A-Za-z0-9+/]{100,}={0,3}" },
  { start: "fm1r_", pattern: "\\bfm1r_[A-Za-z0-9+/]{100,}={0,3}" },
  { start: "fm2_", pattern: "\\bfm2_[A-Za-z0-9+/]{100,}={0,3}" },
  { start: "dop_v1_", pattern: `\\bdop_v1_[0-9a-f]{64}${END}` },
  { start: "doo_v1_", pattern: `\\bdoo_v1_[0-9a-f]{64}${END}` },
  { start: "dor_v1_", pattern: `\\bdor_v1_[0-9a-f]{64}${END}` },
  // Of Vault a root token has 24, the others have more.
  {
    start: "hvs.",
    pattern: "\\bhvs\\.(?:[A-Za-z0-9]{24}(?![A-Za-z0-9_(-])|[A-Za-z0-9_-]{90,})",
  },
  { start: "hvb.", pattern: "\\bhvb\\.[A-Za-z0-9_-]{130,}" },
  {
    start: "dp.",
    pattern: `\\bdp\\.(?:pt|ct|sa|scim|audit|st(?:\\.[a-z0-9_-]{2,35})?)\\.[A-Za-z0-9]{40,}${END}`,
  },
  { start: "tskey-", pattern: `\\btskey-[a-z]+-[A-Za-z0-9]{10,}-[A-Za-z0-9]{20,}${END}` },
  { start: "AGE-SECRET-KEY-1", pattern: `\\bAGE-SECRET-KEY-1[0-9A-Z]{58}${END}` },
  { start: "ops_eyJ", pattern: "\\bops_eyJ[A-Za-z0-9+/]{100,}={0,2}" },
  // Google: a client's secret, a sign-in, what renews it, and the newer key of Gemini.
  { start: "GOCSPX-", pattern: `\\bGOCSPX-[A-Za-z0-9_-]{28}${END}` },
  { start: "ya29.", pattern: "\\bya29\\.(?:[a-z]\\.)?[A-Za-z0-9_-]{60,}" },
  { start: "1//0", pattern: "\\b1//0[A-Za-z0-9_-]{80,}" },
  { start: "AQ.Ab", pattern: "\\bAQ\\.Ab[A-Za-z0-9_-]{45,}" },
  // Services that an agent works in: Linear, Notion, Airtable, Atlassian, Slack's app keys, Telegram, Figma, Postman, Shopify, Square,
  // SendGrid, Resend, Supabase, Databricks, PostHog, Sentry, Grafana.
  { start: "lin_", pattern: `\\blin_(?:api|oauth)_[A-Za-z0-9]{40,}${END}` },
  { start: "secret_", pattern: `\\bsecret_[A-Za-z0-9]{43}${END}` },
  { start: "ntn_", pattern: `\\bntn_[A-Za-z0-9]{46}${END}` },
  { start: "pat", pattern: `\\bpat[A-Za-z0-9]{14}\\.[0-9a-f]{64}${END}` },
  { start: "ATATT3", pattern: "\\bATATT3[A-Za-z0-9_-]{100,}(?:=[0-9A-F]{8})?" },
  { start: "ATCTT3", pattern: "\\bATCTT3[A-Za-z0-9_-]{60,}(?:=[0-9A-F]{8})?" },
  { start: "apify_api_", pattern: `\\bapify_api_[A-Za-z0-9]{36}${END}` },
  { start: "xoxe-", pattern: "\\bxoxe-[0-9]-[A-Za-z0-9-]{100,}" },
  { start: "xapp-", pattern: `\\bxapp-[0-9]-[A-Z0-9]{9,}-[0-9]{9,}-[0-9a-f]{64}${END}` },
  { start: ":AA", pattern: "(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])" },
  { start: "figd_", pattern: "\\bfigd_[A-Za-z0-9_-]{40,}" },
  { start: "PMAK-", pattern: `\\bPMAK-[0-9a-f]{24}-[0-9a-f]{34}${END}` },
  { start: "shp", pattern: `\\bshp(?:at|ca|pa|ss|ua)_[0-9a-f]{32}${END}` },
  { start: "sq0csp-", pattern: "\\bsq0csp-[A-Za-z0-9_-]{43,}" },
  { start: "SG.", pattern: `\\bSG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}${END}` },
  { start: "re_", pattern: `\\bre_(?=[a-z0-9_]{0,32}[A-Z])[A-Za-z0-9]{8}_[A-Za-z0-9]{24}${END}` },
  { start: "sbp_", pattern: `\\bsbp_[0-9a-f]{40}${END}` },
  { start: "sb_secret_", pattern: `\\bsb_secret_${MADE}[A-Za-z0-9_-]{28,}` },
  { start: "dapi", pattern: `\\bdapi[0-9a-f]{32}(?:-[0-9])?${END}` },
  { start: "phx_", pattern: `\\bphx_[A-Za-z0-9]{43,}${END}` },
  { start: "sntrys_eyJ", pattern: "\\bsntrys_eyJ[A-Za-z0-9+/=_-]{60,}" },
  { start: "sntryu_", pattern: `\\bsntryu_[0-9a-f]{64}${END}` },
  { start: "glsa_", pattern: `\\bglsa_[A-Za-z0-9]{32}_[0-9a-f]{8}${END}` },
  { start: "glc_eyJ", pattern: "\\bglc_eyJ[A-Za-z0-9+/]{40,}={0,2}" },
  // The rest of the services that the table of named shapes knows (secret-redaction.ts of core): Fireworks, Together, Bedrock, Tavily,
  // Pinecone, E2B, Daytona. Here too, because the screen of a command's output reads only these rows.
  { start: "fw_", pattern: "\\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}(?![A-Za-z0-9_])" },
  { start: "tgp_v1_", pattern: `\\btgp_v1_${MADE}[A-Za-z0-9_-]{20,}` },
  { start: "ABSK", pattern: "\\bABSK[A-Za-z0-9+/]{40,}={0,2}" },
  { start: "tvly-", pattern: `\\btvly-${MADE}[A-Za-z0-9-]{20,}` },
  { start: "pcsk_", pattern: `\\bpcsk_${MADE}[A-Za-z0-9_]{20,}` },
  { start: "e2b_", pattern: `\\be2b_[0-9a-f]{20,}${END}` },
  { start: "dtn_", pattern: `\\bdtn_[0-9a-f]{20,}${END}` },
]);

const STARTS = KEY_STARTS.map(({ start }) => start.replace(/[./]/gu, "\\$&")).join("|");
/** What any key can go on with; the shortest one has as much behind its beginning. */
const BODY = "(?=[A-Za-z0-9_+/.-]{12})";

/** Finds the `start` of every row, each where a word begins or ends. */
export const KEY_START = new RegExp(`\\b(?:${STARTS})${BODY}`, "g");

/** How the keys begin that the table of named shapes knows (secret-redaction.ts). */
const NAMED_STARTS =
  "sk-|gh[pousr]_|github_pat_|[sr]k_live_|whsec_|AKIA|ASIA|hf_|xox[abposr]-|AIza|gsk_|xai-|fw_|tgp_v1_|ABSK|tvly-|pcsk_|e2b_|dtn_|eyJ";

/**
 * A sign that is written with letters and stands right before a key: a line break as `\n` in a JSON text or a Python repr, a `=` as
 * `%3D` or `\u003d`, the end of a colour code. Its last letter hides that a word begins there.
 */
export const WRITTEN_SIGN = new RegExp(
  `(?:\\\\[nrtbfv]|\\\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|\\[[0-9;]{0,16}m)(?=(?:${NAMED_STARTS}|${STARTS})${BODY})`,
  "g",
);

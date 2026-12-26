/**
 * Keys that are known by their beginning, their length and their letters, whatever stands around them. Each row is one form that a
 * provider writes on all its keys; a form that ordinary text can have too is not here (Mailgun's `key-` and an md5, Cohere's 40
 * letters). Such a key is hidden only behind a name like `API_KEY=`.
 *
 * `start` is a piece that every key of the row has. {@link KEY_START} looks for all of them in one go, and a pattern runs only over a
 * text that has its piece.
 *
 * A provider has a new form: write one row here, then run `node scripts/sync-key-starts.mjs`. It writes this file into the other
 * packages, so that none of it is a public export, and the rows into the two Python packages. From it read the masks, the check of a
 * project before it is deployed, what is sent about usage, and the question whose key somebody has typed;
 * secret-key-starts.test.ts of core holds all of them together.
 */
export interface KeyStart {
  readonly start: string;
  /** Both languages read it: no named groups, no flags, no lookbehind of open length. */
  readonly pattern: string;
  /** Whose key it is, as `omega login` calls the provider. */
  readonly vendor?: string;
  /** What `secretValueShape` of core calls it. */
  readonly shape?: string;
  /** Something else can look like it, if seldom. It is hidden, but no deployment is refused for it. */
  readonly unsure?: true;
  /** Read in front of the key as well before a deployment is refused, where some of what fits the form is harmless. */
  readonly sure?: string;
}

/** Without a digit or a capital it is a manual that speaks, with `your-personal-access-token` behind the beginning. */
const MADE = "(?=[a-z_-]{0,40}[A-Z0-9])";
const END = "(?![A-Za-z0-9])";

/** A name in a program has no digit so early, `fw_UpdateFirmwareImageFromFlash` for example. Of the keys of 24 signs one in seventy has none. */
const HAS_DIGIT = "(?=[A-Za-z_]{1,80}[0-9])";
/** `supabase start` gives this secret to every project on every computer, and it opens only the database there. */
const NOT_THE_LOCAL_ONE = "(?!\\w{10}N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz)";

export const KEY_STARTS: readonly KeyStart[] = Object.freeze([
  // With a "-" in them these were only hidden in part. They stand first: the general form of `sk-` would take their beginning away.
  {
    start: "sk-ant-",
    pattern: `\\bsk-ant-${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "anthropic",
    shape: "anthropic-key",
  },
  {
    start: "sk-proj-",
    pattern: `\\bsk-proj-${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "openai",
    shape: "openai-key",
  },
  {
    start: "sk-svcacct-",
    pattern: `\\bsk-svcacct-${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "openai",
    shape: "openai-key",
  },
  {
    start: "sk-admin-",
    pattern: `\\bsk-admin-${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "openai",
    shape: "openai-key",
  },
  {
    start: "sk-or-",
    pattern: `\\bsk-or-${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "openrouter",
    shape: "openai-key",
  },
  { start: "sk-lf-", pattern: `\\bsk-lf-${MADE}[A-Za-z0-9_-]{20,}`, shape: "openai-key" },
  // Models and what agents use beside them: LangSmith, Perplexity, NVIDIA, Cerebras, Replicate, Firecrawl, ElevenLabs, Jina,
  // LlamaCloud, Mem0.
  { start: "lsv2_", pattern: `\\blsv2_(?:pt|sk)_[0-9a-f]{32}_[0-9a-f]{10}${END}` },
  { start: "pplx-", pattern: `\\bpplx-[A-Za-z0-9]{48}${END}`, vendor: "perplexity" },
  { start: "nvapi-", pattern: "\\bnvapi-[A-Za-z0-9_-]{60,}", vendor: "nvidia" },
  { start: "csk-", pattern: `\\bcsk-[a-z0-9]{48}${END}`, vendor: "cerebras" },
  { start: "r8_", pattern: `\\br8_[A-Za-z0-9]{37}${END}` },
  { start: "fc-", pattern: `\\bfc-[0-9a-f]{32}${END}`, unsure: true },
  { start: "sk_", pattern: `\\bsk_[0-9a-f]{48}${END}`, unsure: true },
  { start: "ls__", pattern: `\\bls__[0-9a-f]{32}${END}`, unsure: true },
  { start: "jina_", pattern: "\\bjina_[A-Za-z0-9_-]{60,}" },
  { start: "llx-", pattern: `\\bllx-[A-Za-z0-9]{48}${END}` },
  { start: "m0-", pattern: `\\bm0-[A-Za-z0-9]{40}${END}`, unsure: true },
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
  { start: "1//0", pattern: "\\b1//0[A-Za-z0-9_-]{80,}", unsure: true },
  // Of 53 signs. A digit stands early in it, which a name such as `AQ.getTheIndexOfTheAirQualityInTheWholeCity` has not.
  {
    start: "AQ.",
    pattern: "\\bAQ\\.(?=[A-Za-z_-]{0,40}[0-9])[A-Za-z0-9_-]{40,}",
    vendor: "google",
    shape: "google-api-key",
  },
  // Services that an agent works in: Linear, Notion, Airtable, Atlassian, Slack's app keys, Telegram, Figma, Postman, Shopify, Square,
  // SendGrid, Resend, Supabase, Databricks, PostHog, Sentry, Grafana.
  { start: "lin_", pattern: `\\blin_(?:api|oauth)_[A-Za-z0-9]{40,}${END}` },
  { start: "secret_", pattern: `\\bsecret_[A-Za-z0-9]{43}${END}`, unsure: true },
  { start: "ntn_", pattern: `\\bntn_[A-Za-z0-9]{46}${END}` },
  { start: "pat", pattern: `\\bpat[A-Za-z0-9]{14}\\.[0-9a-f]{64}${END}`, unsure: true },
  { start: "ATATT3", pattern: "\\bATATT3[A-Za-z0-9_-]{100,}(?:=[0-9A-F]{8})?" },
  { start: "ATCTT3", pattern: "\\bATCTT3[A-Za-z0-9_-]{60,}(?:=[0-9A-F]{8})?" },
  { start: "apify_api_", pattern: `\\bapify_api_[A-Za-z0-9]{36}${END}` },
  { start: "xoxe-", pattern: "\\bxoxe-[0-9]-[A-Za-z0-9-]{100,}", shape: "slack-token" },
  {
    start: "xapp-",
    pattern: `\\bxapp-[0-9]-[A-Z0-9]{9,}-[0-9]{9,}-[0-9a-f]{64}${END}`,
    shape: "slack-token",
  },
  {
    start: ":AA",
    pattern: "(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])",
    unsure: true,
  },
  { start: "figd_", pattern: "\\bfigd_[A-Za-z0-9_-]{40,}" },
  { start: "PMAK-", pattern: `\\bPMAK-[0-9a-f]{24}-[0-9a-f]{34}${END}` },
  { start: "shp", pattern: `\\bshp(?:at|ca|pa|ss|ua)_[0-9a-f]{32}${END}` },
  { start: "sq0csp-", pattern: "\\bsq0csp-[A-Za-z0-9_-]{43,}" },
  { start: "SG.", pattern: `\\bSG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}${END}` },
  {
    start: "re_",
    pattern: `\\bre_(?=[a-z0-9_]{0,32}[A-Z])[A-Za-z0-9]{8}_[A-Za-z0-9]{24}${END}`,
    unsure: true,
  },
  { start: "sbp_", pattern: `\\bsbp_[0-9a-f]{40}${END}` },
  {
    start: "sb_secret_",
    pattern: `\\bsb_secret_${MADE}[A-Za-z0-9_-]{28,}`,
    sure: NOT_THE_LOCAL_ONE,
  },
  { start: "dapi", pattern: `\\bdapi[0-9a-f]{32}(?:-[0-9])?${END}`, unsure: true },
  { start: "phx_", pattern: `\\bphx_[A-Za-z0-9]{43,}${END}` },
  { start: "sntrys_eyJ", pattern: "\\bsntrys_eyJ[A-Za-z0-9+/=_-]{60,}" },
  { start: "sntryu_", pattern: `\\bsntryu_[0-9a-f]{64}${END}` },
  { start: "glsa_", pattern: `\\bglsa_[A-Za-z0-9]{32}_[0-9a-f]{8}${END}` },
  { start: "glc_eyJ", pattern: "\\bglc_eyJ[A-Za-z0-9+/]{40,}={0,2}" },
  // The rest of the services that the table of named shapes knows (secret-redaction.ts of core): Fireworks, Together, Bedrock, Tavily,
  // Pinecone, E2B, Daytona. Here too, because the screen of a command's output reads only these rows.
  {
    start: "fw_",
    pattern: "\\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}(?![A-Za-z0-9_])",
    vendor: "fireworks",
    shape: "fireworks-key",
    sure: HAS_DIGIT,
  },
  {
    start: "tgp_v1_",
    pattern: `\\btgp_v1_${MADE}[A-Za-z0-9_-]{20,}`,
    vendor: "together",
    shape: "together-key",
  },
  // Behind these letters stands `BedrockAPIKey` in base64. The other row is for a name that somebody gave.
  {
    start: "ABSKQmVkcm9ja0FQSUtleS",
    pattern: "\\bABSKQmVkcm9ja0FQSUtleS[A-Za-z0-9+/]{40,}={0,2}",
    shape: "bedrock-key",
  },
  { start: "ABSK", pattern: "\\bABSK[A-Za-z0-9+/]{40,}={0,2}", shape: "bedrock-key", unsure: true },
  { start: "tvly-", pattern: `\\btvly-${MADE}[A-Za-z0-9-]{20,}`, shape: "tavily-key" },
  { start: "pcsk_", pattern: `\\bpcsk_${MADE}[A-Za-z0-9_]{20,}`, shape: "pinecone-key" },
  { start: "e2b_", pattern: `\\be2b_[0-9a-f]{20,}${END}`, shape: "e2b-key", unsure: true },
  { start: "dtn_", pattern: `\\bdtn_[0-9a-f]{20,}${END}`, shape: "daytona-key", unsure: true },
  // What a GitHub app gets since 2026, with a JSON Web Token in it; GITHUB_TOKEN of GitHub Actions is one.
  {
    start: "ghs_",
    pattern: "\\bghs_[0-9]{1,20}_eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{16,}",
    shape: "github-token",
  },
  // Bedrock for some hours, and the keys of Cloudflare and of Vercel, which have a beginning since 2026.
  {
    start: "bedrock-api-key-",
    pattern: "\\bbedrock-api-key-[A-Za-z0-9+/]{100,}={0,2}",
    shape: "bedrock-key",
  },
  { start: "cfk_", pattern: `\\bcfk_${MADE}[A-Za-z0-9_-]{40,}` },
  { start: "cfut_", pattern: `\\bcfut_${MADE}[A-Za-z0-9_-]{40,}` },
  { start: "cfat_", pattern: `\\bcfat_${MADE}[A-Za-z0-9_-]{40,}` },
  { start: "vcp_", pattern: `\\bvcp_${MADE}[A-Za-z0-9]{24,}${END}`, sure: HAS_DIGIT },
  { start: "vci_", pattern: `\\bvci_${MADE}[A-Za-z0-9]{24,}${END}`, sure: HAS_DIGIT },
  { start: "vca_", pattern: `\\bvca_${MADE}[A-Za-z0-9]{24,}${END}`, sure: HAS_DIGIT },
  { start: "vcr_", pattern: `\\bvcr_${MADE}[A-Za-z0-9]{24,}${END}`, sure: HAS_DIGIT },
  { start: "vck_", pattern: `\\bvck_${MADE}[A-Za-z0-9]{24,}${END}`, sure: HAS_DIGIT },
]);

/**
 * The forms that the table of named shapes has too (secret-redaction.ts of core), which the masks read there. They stand here for all
 * who ask about every form.
 */
export const NAMED_KEYS: readonly KeyStart[] = Object.freeze([
  { start: "gh", pattern: `\\bgh[pousr]_[A-Za-z0-9]{30,}${END}` },
  { start: "github_pat_", pattern: "\\bgithub_pat_[A-Za-z0-9_]{40,}" },
  { start: "k_live_", pattern: `\\b[sr]k_live_[A-Za-z0-9]{16,}${END}` },
  { start: "whsec_", pattern: `\\bwhsec_[A-Za-z0-9]{24,}${END}` },
  { start: "AKIA", pattern: `\\bAKIA[0-9A-Z]{16}${END}` },
  { start: "ASIA", pattern: `\\bASIA[0-9A-Z]{16}${END}` },
  { start: "hf_", pattern: `\\bhf_[A-Za-z0-9]{30,}${END}`, vendor: "huggingface" },
  { start: "xox", pattern: `\\bxox[abposr]-(?=[A-Za-z-]{0,20}[0-9])[A-Za-z0-9-]{16,}` },
  { start: "AIza", pattern: `\\bAIza[0-9A-Za-z_-]{35}${END}`, vendor: "google" },
  { start: "gsk_", pattern: `\\bgsk_[A-Za-z0-9]{40,}${END}`, vendor: "groq" },
  { start: "xai-", pattern: `\\bxai-[A-Za-z0-9]{40,}${END}`, vendor: "xai" },
  // An older one of OpenAI, and those of DeepSeek, Moonshot and others: nothing behind `sk-` says whose it is.
  { start: "sk-", pattern: `\\bsk-(?=[A-Za-z]{0,31}[0-9])[A-Za-z0-9]{32,}${END}` },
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

const ALL: readonly KeyStart[] = Object.freeze([...KEY_STARTS, ...NAMED_KEYS]);
/** The rows whose keys begin with something else than their piece, or whose piece is no beginning of a word. */
const isInside = ({ start }: KeyStart): boolean => !/^\w/u.test(start) || start === "k_live_";
const written = ({ start }: KeyStart): string => start.replace(/[./]/gu, "\\$&");
const anyOf = (rows: readonly KeyStart[]): string => {
  const front = rows.filter((row) => !isInside(row));
  const starts = front.map(written).join("|");
  return [
    `(?=(?:${starts}))(?:${front.map(({ pattern }) => pattern).join("|")})`,
    ...rows.filter(isInside).map(({ pattern }) => pattern),
  ].join("|");
};

/** What a manual or a template writes in the place of a key: `sk-or-v1-your-key-here`, `pplx-xxxxxxxx`. */
const STAND_IN =
  "(?![A-Za-z0-9_-]{0,200}(?:your|YOUR|Your|here|HERE|fake|FAKE|test|TEST|demo|DEMO|dummy|DUMMY|sample|SAMPLE|example|EXAMPLE|xxxxx|XXXXX|aaaaaa|AAAAAA|000000|111111|123456|abcdef|ABCDEF|change|CHANGE|replace|REPLACE|insert|INSERT|placeholder|PLACEHOLDER))";
/** The keys for which a deployment is refused, each row with its form. */
export const SURE_KEYS: readonly KeyStart[] = Object.freeze(
  ALL.filter(({ unsure }) => unsure !== true).map(({ start, pattern, sure = "" }) => ({
    start,
    pattern: pattern.startsWith("\\b") ? `\\b${STAND_IN}${sure}${pattern.slice(2)}` : pattern,
  })),
);
/** One pattern for all of them. */
export const SURE_KEY: string = anyOf(SURE_KEYS);
/** One pattern for a whole key of any row, to mask it. */
export const ANY_KEY: string = anyOf(ALL);

/** A text that is one whole key, and nothing else. */
export const WHOLE_KEY = new RegExp(`^(?:${ANY_KEY})$`);

const OF_VENDORS = ALL.filter(({ vendor }) => vendor !== undefined);
/** A pattern for how the keys begin whose provider `omega login` knows. */
export const VENDOR_START: string = OF_VENDORS.map(written).join("|");
/** The provider whose keys begin as `key` does. A bare `sk-` says nothing: OpenAI, DeepSeek, Moonshot and others share it. */
export const vendorOfKey = (key: string): string | undefined =>
  OF_VENDORS.find(({ start }) => key.startsWith(start))?.vendor;

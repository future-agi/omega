/**
 * @module @omega/hub/secret-rules
 *
 * The folders, file names and text shapes that commonly hold secrets: the rules `omega deploy` leaves files out of a
 * bundle by (packages/agent-server/src/deploy/bundle.ts and secret-shapes.ts). This package has no dependencies, so
 * they are written here too; test/secret-rules.test.mjs compares them with the recorded rules both bundlers follow.
 */

/** Folders that hold secrets, by exact name. */
export const SECRET_FOLDERS = ["secrets", ".secrets", ".ssh", ".aws", ".kube"];

/** File names that commonly hold secrets, in any letter case, and the example file that is kept. */
export const SECRET_FILES = {
  kept: [".env.example"],
  names: [
    ".env",
    ".envrc",
    ".dev.vars",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".htpasswd",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "credentials.json",
    "token.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "kubeconfig",
    "kubeconfig.yaml",
    "kubeconfig.yml",
  ],
  startsWith: [".env.", ".dev.vars."],
  patterns: [
    /^credentials[^/]*\.json$/i,
    /(?:^|[-_.])service[-_]?account(?:[-_.][^/]*)?\.json$/i,
    /\.tfstate(?:\.backup)?$/i,
    /\.tfvars(?:\.json)?$/i,
    /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  ],
};

// Code or a template that fills a value in, which is no value itself: `{pw}`, `{os.environ["PW"]}`, `${PW}`, `{{pw}}`,
// `$PW`, `%s`, `%(pw)s`, `<password>` and `"+pw+"`. `${PW:-text}` is not one of them, since the text is a value; `${PW:-$OTHER}` is one.
const NAME = String.raw`\\?["'][\w.-]{1,64}\\?["']`;
const CODE = String.raw`(?:[\w$.?!()[\]]|\[${NAME}\]|(?:get|getenv|env)\(${NAME}\)){0,200}`;
const VARIABLE = String.raw`\$(?:[A-Za-z_]\w{0,127}|\{[A-Za-z_]\w{0,127}\})`;
const PLACEHOLDERS = [
  String.raw`\$?\{(?:\d{0,2}|[A-Za-z_$]${CODE}(?::?-(?:${VARIABLE})?|:\?[\w.-]{0,64})?)\}`,
  String.raw`\$?\{\{[A-Za-z_$][\w$.]{0,200}\}\}`,
  String.raw`\$[A-Za-z_]\w{0,200}`,
  String.raw`%(?:\([\w.-]{1,64}\))?s`,
  String.raw`<[A-Za-z_][\w.-]{0,64}>`,
  String.raw`["'\x60]\+[A-Za-z_$]${CODE}\+["'\x60]`,
].join("|");

// A connection URI with a password, unless the password is placeholders only. The user name may be a shell variable with a
// default (`${DB_USER:-app}`) unless its name says that it is a secret. After a second `@` the password goes on.
const URI_USER = String.raw`(?:[^/\s:@]{0,1024}\$\{(?!\w{0,128}(?:pass|pw|secret|key|token|auth(?!or(?!i[sz]))|cred(?:ential|s?(?![a-z])))\w{0,128}:-(?!(?:${VARIABLE})?\}))\w{1,128}:[-?](?:${VARIABLE}|[^{}\s/:@]{0,1024})\}){0,8}[^/\s:@]{0,1024}`;
const URI_PASSWORD = new RegExp(
  String.raw`\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/(?!${URI_USER}(?::(?:${PLACEHOLDERS}){1,16})?@(?![^/\s@"'\x60]{0,1000}@))[^/\s:@]{1,65536}:[^/\s@]{1,65536}@`,
  "i",
);

/**
 * Values that are secrets, each with the words a finding names it by. Every repeat has an upper limit, so that a file
 * with a very long run of characters can be checked.
 * @type {[string, RegExp][]}
 */
export const SECRET_SHAPES = [
  ["an embedded private key", /-----BEGIN [A-Z0-9 ]{0,65536}PRIVATE KEY-----/],
  ["an API key", /\bsk-(?:ant-|proj-|live-|test-)[A-Za-z0-9_-]{16,65536}/],
  ["a live API key", /\b(?:sk|rk)_live_[A-Za-z0-9]{16,65536}/],
  ["a webhook secret", /\bwhsec_[A-Za-z0-9_-]{16,65536}/],
  ["a GitHub token", /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,65536}/],
  ["a GitHub personal access token", /\bgithub_pat_[A-Za-z0-9_]{20,65536}/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{16,65536}/],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{20,65536}/],
  ["an AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["a Slack token", /\bxox[baprs]-[A-Za-z0-9-]{16,65536}/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a connection URI with an embedded password", URI_PASSWORD],
];

/** The part of an entry path that is named like a secret: its first such folder (`config/secrets/`), else the file; or null. */
export function secretPath(rel) {
  const parts = rel.split("/");
  const folder = parts.slice(0, -1).findIndex((part) => SECRET_FOLDERS.includes(part));
  if (folder >= 0) return `${parts.slice(0, folder + 1).join("/")}/`;
  const name = parts.at(-1) ?? "";
  const lower = name.toLowerCase();
  if (SECRET_FILES.kept.includes(lower)) return null;
  const secret =
    SECRET_FILES.names.includes(lower) ||
    SECRET_FILES.startsWith.some((start) => lower.startsWith(start)) ||
    SECRET_FILES.patterns.some((pattern) => pattern.test(name));
  return secret ? rel : null;
}

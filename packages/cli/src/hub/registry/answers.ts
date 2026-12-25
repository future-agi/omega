/**
 * What a Hub registry answer must hold before a command reads it. Something else can answer in the registry's place (a
 * proxy, a sign-in page, a wrong `--registry`); without this check a command failed on a missing field with a sentence
 * about Omega's own code, or quoted the start of the page. Only the fields a command relies on are checked, so a
 * registry may add fields and leave out optional ones.
 */
import { ownField } from "../../own-fields.js";

export type Shape = (value: unknown) => boolean;

const text: Shape = (value) => typeof value === "string";
const maybe =
  (shape: Shape): Shape =>
  (value) =>
    value === undefined || value === null || shape(value);
const list =
  (shape: Shape): Shape =>
  (value) =>
    Array.isArray(value) && value.every((item) => shape(item));
const record =
  (fields: Readonly<Record<string, Shape>> = {}): Shape =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(fields).every(([name, shape]) => shape(ownField(value, name)));

const account = {
  publishers: list(record({ handle: maybe(text) })),
  token: maybe(record({ publisher: maybe(text), expiresAt: maybe(text) })),
};

/** `GET /me`, as `publish` reads it. */
export const isAccount: Shape = record(account);
/** `GET /me`, as `login` reads it: it also names the user. */
export const isSignedIn: Shape = record({ ...account, user: record({ email: maybe(text) }) });

/** One page of `GET /entries`. */
export const isCardPage: Shape = record({
  results: list(
    record({
      ref: text,
      kind: text,
      title: maybe(text),
      latestVersion: maybe(text),
      publisher: record({ tier: text }),
    }),
  ),
  next: maybe(text),
});

const listed = record({
  digest: text,
  bundleSha256: text,
  yankedReason: maybe(text),
  sourceCommit: maybe(text),
  approvedAt: maybe(text),
  disclosure: maybe(record({ summary: maybe(text) })),
  manifest: record({
    title: maybe(text),
    tagline: maybe(text),
    keys: (value) => !Array.isArray(value) || value.every((key) => record()(key)),
  }),
});

/** One version. A version that is neither approved nor yanked is refused by its status, so nothing else is asked of it. */
export const isVersion: Shape = (value) =>
  record({ version: text, status: text })(value) &&
  (!["approved", "yanked"].includes(String(ownField(value, "status"))) || listed(value));

/** `GET /entries/<publisher>/<name>`. */
export const isEntry: Shape = record({
  publisher: record({ handle: maybe(text), tier: text, displayName: maybe(text) }),
  title: maybe(text),
  tagline: maybe(text),
  latestVersion: maybe(text),
  latest: maybe(isVersion),
});

/** The answer to an upload. */
export const isReceipt: Shape = record({ id: text, status: maybe(text), url: maybe(text) });

/** One submission, as its submitter sees it. */
export const isSubmission: Shape = record({
  id: text,
  publisher: maybe(text),
  status: text,
  updatedAt: maybe(text),
  name: maybe(text),
  version: maybe(text),
  hints: maybe(record({ name: maybe(text), version: maybe(text) })),
  report: maybe(record({ steps: maybe(list(record({ findings: maybe(list(record())) }))) })),
  checkSummary: maybe(record({ steps: maybe(record()) })),
  decision: maybe(record({ decision: text, notes: maybe(list(record())) })),
  confirmedDisclosure: maybe(record()),
});
/** The list also prints when each one changed. */
export const isSubmissionList: Shape = list(
  (value) => isSubmission(value) && record({ updatedAt: text })(value),
);

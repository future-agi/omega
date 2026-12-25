/**
 * Whether the text of a script, or a command of the line itself, acts somewhere else: it publishes, deploys, sends, or
 * changes or deletes what lies on another computer or in a database. No yes may carry that ahead. The list of far-acts.ts
 * names what always asks; here a word is enough, because a false find only takes the choice "don't ask again" away.
 */
import { commandsWrittenIn } from "@omega/core";
import { regExpReplace, regExpTest } from "../own-fields.js";
import { farAct } from "./far-acts.js";
import type { PlainWord } from "./plain-command-line.js";

export interface ActsElsewhere {
  readonly why: string;
  /** The word that says so. */
  readonly act?: string;
  /** Or the program. */
  readonly far?: string;
  /** Or the whole sentence behind "Always asks: ". */
  readonly always?: string;
}

const listOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Programs that work on other computers, services and databases, whatever stands behind them. */
const FAR_PROGRAMS = listOf(
  "aws aws2 awslocal gcloud gsutil bq az azcopy oci ibmcloud doctl hcloud linode-cli scw vultr-cli " +
    "kubectl oc helm helmfile kustomize skaffold tilt argocd flux istioctl eksctl kops nomad consul vault boundary " +
    "terraform tofu terragrunt pulumi cdk cdktf crossplane packer ansible ansible-playbook salt knife " +
    "vercel vc netlify ntl fly flyctl heroku railway render wrangler firebase firebase-tools supabase amplify surge sls serverless eb " +
    "gh-pages np shipit goreleaser jreleaser fastlane eas ssh scp sftp rsync rclone s3cmd s4cmd restic borg croc " +
    "psql pg_dump pg_restore pgcli createdb dropdb mysql mysqldump mysqladmin mariadb sqlite3 sqlcmd cqlsh redis-cli " +
    "valkey-cli mongo mongosh mongodump mongorestore mongoimport etcdctl liquibase flyway alembic pscale turso neonctl " +
    "docker docker-compose podman nerdctl skopeo oras crane cosign crontab launchctl systemctl osascript " +
    "twine gem gh glab hub jfrog stripe twilio ngrok cloudflared curl wget httpie xh nc ncat netcat telnet ftp lftp " +
    "sendmail mutt msmtp",
);
/** Words of a text that say that it acts somewhere else. */
const FAR_WORDS = listOf(
  "publish unpublish push deploy undeploy redeploy release upload submit destroy yank promote rollback migrate " +
    "migration migrations drop truncate purge flush flushall flushdb revoke refund refunds charge payout teardown terminate reset deprecate",
);
/** Words that only say so when they are no option: `find -delete` clears a folder here. */
const DELETING_WORDS = listOf("delete undelete seed");

/** The programs and words `text` names, without the settings in front (`NODE_ENV=production`). */
function namesIn(text: string): readonly string[] {
  return text.split(/[\s'"`;|&()<>{},]+/u).filter((word) => !regExpTest(/^[A-Za-z_]\w*=/u, word));
}

/** `/usr/bin/npm`, `vercel@latest` and `npm.cmd` are the programs `npm` and `vercel`. */
const programOf = (word: string): string =>
  regExpReplace(
    regExpReplace(word.split("/").at(-1) ?? word, /(?!^)@[\w.^~-]+$/u, ""),
    /\.(?:exe|cmd|bat|ps1)$/iu,
    "",
  ).toLowerCase();

function wordIn(word: string): string | undefined {
  // `cargo build --release` builds; `--resetMocks` is one word.
  const isOption = word.startsWith("-");
  if (word === "--release") return undefined;
  if (word.startsWith("db:") || word === "dist-tag") return word;
  const parts = word.split(isOption ? /[^A-Za-z]+/u : /[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/u);
  return parts
    .map((part) => part.toLowerCase())
    .find((part) => FAR_WORDS.has(part) || (!isOption && DELETING_WORDS.has(part)));
}

/** Programs that carry files from here to somewhere else. */
const CARRIERS = listOf(
  "rclone rsync scp sftp ftp lftp s3cmd s4cmd gsutil azcopy surge gh-pages croc",
);
const far = (program: string): ActsElsewhere => ({
  why: `${program} reaches far`,
  far: program,
  ...(CARRIERS.has(program)
    ? { always: `this can send files to another computer (${program})` }
    : {}),
});
const act = (word: string): ActsElsewhere => ({
  why: `${word} is asked about each time`,
  act: word,
});

/**
 * What a script with this text does somewhere else; undefined for every other text. A line of package.json that Omega cannot
 * read to its end counts as one that does. A shell file has variables and loops as a rule, so its words decide alone.
 */
export function whatTextSends(
  text: string,
  of: "package.json" | "a file" = "package.json",
): ActsElsewhere | undefined {
  for (const word of namesIn(text)) {
    const program = programOf(word);
    if (FAR_PROGRAMS.has(program)) return far(program);
    const found = wordIn(word);
    if (found !== undefined) return act(found);
  }
  const listed = farAct(text);
  if (listed !== undefined) return { why: listed, always: listed };
  if (of === "a file" || !commandsWrittenIn(text).unread) return undefined;
  const unread = "Omega cannot read everything its script will run";
  return { why: unread, always: unread };
}

/** Programs that start the command behind them. */
const STARTERS = listOf(
  "npx bunx pnpx uvx pipx npm pnpm yarn bun exec x dlx run bundle poetry uv env sudo doas time nohup nice cross-env " +
    "dotenv dotenvx doppler op chamber corepack volta mise xargs",
);
/** Programs of a line that delete, beside those the gate knows. In a script that clears its own output they are nothing special. */
const DELETES = listOf("rimraf del del-cli trash unlink");
/** Programs that run the text they are handed. */
const RUNS_TEXT = listOf("tmux screen watch parallel script expect at batch su runuser");

/** What a program of the list changes over there, beside {@link FAR_WORDS}. */
const CHANGES_THERE = listOf(
  "send apply delete deletion rm rb remove uninstall scale create set put add edit update exec authorize api run",
);
/** Programs that only read what stands behind them; an address behind `curl` is judged by itself. */
const READERS = listOf(
  "grep rg ag find fd awk sed cat bat ls head tail less more echo printf diff man which type sort jq tree wc curl wget",
);

/** The same for a command of the line: its program, also behind a starter, and the first words behind that. */
export function whatWordsSend(words: readonly PlainWord[]): ActsElsewhere | undefined {
  const plain = words.filter(
    ({ text, quoted }) => !quoted && !text.startsWith("-") && !regExpTest(/^[A-Za-z_]\w*=/u, text),
  );
  const start = plain.findIndex(({ text }) => !STARTERS.has(programOf(text)));
  if (start < 0) return undefined;
  // `chamber exec service -- terraform destroy`: what stands behind the dashes is started.
  const dashes = words.findIndex(({ text }) => text === "--");
  if (start > 0 && dashes > 0) {
    const behind = whatWordsSend(words.slice(dashes + 1));
    if (behind !== undefined) return behind;
  }
  const program = programOf(plain[start]!.text);
  if (DELETES.has(program)) return { ...act(program), always: `this deletes files (${program})` };
  if (RUNS_TEXT.has(program)) {
    const always = `Omega cannot read what ${program} will run`;
    return { why: always, always };
  }
  // What `git stash push` does stays here: which words of git send something is decided where git is read.
  if (program === "git" || READERS.has(program)) return undefined;
  const first = plain.slice(start, start + 5).map(({ text }) => text);
  const found = first
    .slice(0, 4)
    .map(wordIn)
    .find((word) => word !== undefined);
  if (FAR_PROGRAMS.has(program)) {
    const changes = first
      .slice(1)
      .flatMap((word) => word.split("-"))
      .find((word) => CHANGES_THERE.has(word));
    const word = found ?? changes;
    return { ...far(program), ...(word === undefined ? {} : { act: word }) };
  }
  return found === undefined ? undefined : act(found);
}

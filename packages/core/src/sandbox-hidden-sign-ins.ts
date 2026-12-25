/**
 * @module sandbox-hidden-sign-ins
 *
 * The line a command gets on stderr when a program could not sign in because the isolation hides ssh keys and saved sign-ins.
 * ssh itself only says that a key is missing or that a file has a bad owner, and aws or npm ask for a new login, which sends
 * their reader to a set-up that is right.
 */

const inLine = (programs: string): RegExp =>
  new RegExp(`(?:^|[\\s;&|(])(?:${programs})(?=\\s|$)`, "u");

/** Programs that sign in with those keys, where a command stands in a line. */
const SIGNS_IN = /(?:^|[\s;&|(])(?:gh|git|rsync|scp|sftp|ssh|ssh-add)(?=\s|$)/;
/** What ssh, git and gh print when they find no key, no agent or no saved sign-in, or cannot read what they need for it. */
const NOT_SIGNED_IN =
  /^(?:Bad owner or permissions on \/etc\/ssh\/|Host key verification failed|Warning: Identity file \S.* not accessible|Could not open a connection to your authentication agent|Error connecting to agent|error: gpg failed to sign the data|To get started with GitHub CLI, please run|fatal: could not read (?:Password|Username) for 'https?:|(?:\S+: )?Permission denied \([\w,-]*publickey)/m;

/** A saved sign-in of another program that the isolation hides. */
interface HiddenSignIn {
  readonly of: string;
  /** Its place in the home folder, one of `SANDBOX_DEFAULT_HOME_SECRET_PATHS`. */
  readonly place: string;
  readonly program: RegExp;
  /** What the program, or a library that signs in the same way, prints when it finds nothing there. */
  readonly says: RegExp;
  /** `says` is an ordinary sentence: it counts only where the program stands in the line. */
  readonly onlyInLine?: true;
}

/** The words are those of the programs themselves, of 25 December 2026. */
const HIDDEN_SIGN_INS: readonly HiddenSignIn[] = [
  {
    of: "AWS",
    place: ".aws",
    program: inLine("aws|cdk|sam|terraform"),
    says: /Unable to locate credentials|The config profile \(\S+\) could not be found|Could not load credentials from any providers|No valid credential sources found/u,
  },
  {
    of: "npm",
    place: ".npmrc",
    program: inLine("npm|npx|pnpm"),
    says: /npm (?:error|ERR!) code ENEEDAUTH/u,
  },
  {
    of: "Google Cloud",
    place: ".config/gcloud",
    program: inLine("gcloud|gsutil|bq"),
    says: /You do not currently have an active account selected|could not find default credentials/u,
  },
  {
    of: "Kubernetes",
    place: ".kube",
    program: inLine("kubectl|helm"),
    says: /The connection to the server localhost:8080 was refused/u,
  },
  {
    of: "Terraform",
    place: ".terraform.d",
    program: inLine("terraform"),
    says: /Required token could not be found/u,
  },
  {
    of: "Azure",
    place: ".azure",
    program: inLine("az"),
    says: /Please run ['"]az login['"] to setup account/u,
  },
  {
    of: "Firebase",
    place: ".config/configstore",
    program: inLine("firebase"),
    says: /have you run firebase login\?|No authorized accounts, run "firebase login"/u,
  },
  {
    of: "Heroku",
    place: ".netrc",
    program: inLine("heroku"),
    says: /Error: not logged in/u,
    onlyInLine: true,
  },
  {
    of: "PyPI",
    place: ".pypirc",
    program: inLine("twine"),
    says: /NonInteractive: Credential not found for /u,
  },
  {
    of: "crates.io",
    place: ".cargo/credentials.toml",
    program: inLine("cargo"),
    says: /no token found/u,
    onlyInLine: true,
  },
  {
    of: "Postgres",
    place: ".pgpass",
    program: inLine("psql|pg_dump|pg_restore"),
    says: /no password supplied/u,
    onlyInLine: true,
  },
  {
    of: "Docker",
    place: ".docker/config.json",
    program: inLine("docker"),
    // A wrong image name ends in the same words, after "repository does not exist".
    says: /^(?![^]*repository does not exist)[^]*(?:requested access to the resource is denied|no basic auth credentials)/u,
  },
  {
    of: "GitHub",
    place: ".config/gh",
    program: inLine("gh"),
    says: /You are not logged into any GitHub hosts/u,
  },
];

/** How a program says that it could not read or make a file; it names the file in the same line. */
const KEPT_OUT =
  /Permission denied|Operation not permitted|Read-only file system|EACCES|EPERM|EROFS/iu;

/** The sign-in that `text` misses: by the words of its program, or because the program in the line names its own hidden place. */
function hiddenSignInOf(text: string, line: string, failed: boolean): HiddenSignIn | undefined {
  const said = HIDDEN_SIGN_INS.find(
    ({ program, says, onlyInLine }) =>
      ((failed && onlyInLine !== true) || program.test(line)) && says.test(text),
  );
  if (said !== undefined || !failed) return said;
  const refused = text.split("\n").filter((part) => KEPT_OUT.test(part));
  return HIDDEN_SIGN_INS.find(
    ({ place, program }) =>
      program.test(line) && refused.some((part) => part.includes(`/${place}`)),
  );
}

const note = (hidden: string, which: string): string =>
  `omega: ${hidden} hidden from commands here, so this cannot sign in, whatever your own set-up is. ` +
  `Run it in a terminal of your own, or start Omega with OMEGA_SHELL_CONFINEMENT=off; commands can then also read ${which} and write outside the workspace.`;

/**
 * `result` with that line where its output says so. `line`: the command as it was asked for. `readable`: the places in the home
 * folder that commands may read all the same, which only macOS can do for a whole place.
 */
export function withHiddenSignInNote<
  T extends { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
>(
  result: T,
  line: string,
  platform: NodeJS.Platform = process.platform,
  readable: readonly string[] = [],
): T {
  const { exitCode, stdout, stderr } = result;
  const failed = exitCode !== 0;
  const add = (hidden: string, which: string): T => {
    const newLine = stderr === "" || stderr.endsWith("\n") ? "" : "\n";
    return { ...result, stderr: `${stderr}${newLine}${note(hidden, which)}\n` };
  };
  if ((failed || SIGNS_IN.test(line)) && (NOT_SIGNED_IN.test(stderr) || NOT_SIGNED_IN.test(stdout)))
    return add(
      platform === "linux"
        ? "your ssh and signing keys, ssh agent and saved git sign-ins are"
        : "your ssh and signing keys and saved git sign-ins are",
      "those keys",
    );
  const other = hiddenSignInOf(stderr, line, failed) ?? hiddenSignInOf(stdout, line, failed);
  if (other === undefined) return result;
  if (platform === "darwin" && readable.some((entry) => entry.endsWith(`/${other.place}`)))
    return result;
  return add(`your ${other.of} sign-in (~/${other.place}) is`, "that sign-in");
}

import { describe, expect, it } from "vitest";
import { withHiddenSignInNote } from "./sandbox-hidden-sign-ins.js";
import { SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "./sandbox-shell-confinement.js";

const told = (stderr: string, line: string, exitCode = 128): string =>
  withHiddenSignInNote({ exitCode, stdout: "", stderr }, line, "linux").stderr;

describe("a command that cannot sign in because of the isolation", () => {
  it.each([
    "Bad owner or permissions on /etc/ssh/ssh_config.d/20-systemd-ssh-proxy.conf\r\nfatal: Could not read from remote repository.\n",
    "Host key verification failed.\n",
    "git@example.com: Permission denied (publickey).\n",
    "fatal: could not read Username for 'https://example.com': No such device or address\n",
    "Warning: Identity file $HOME/.ssh/id not accessible: No such file or directory.\n",
    "To get started with GitHub CLI, please run:  gh auth login\n",
    "error: gpg failed to sign the data\n",
  ])("hears why, and how it works: %s", (stderr) => {
    const text = told(stderr, "bash -lc git push");
    expect(text.startsWith(stderr)).toBe(true);
    expect(text).toContain(
      "omega: your ssh and signing keys, ssh agent and saved git sign-ins are hidden from commands here",
    );
    expect(text).toContain("OMEGA_SHELL_CONFINEMENT=off");
  });

  it("is told so behind a pipe too, but not for a log that only holds such a line", () => {
    const line = "git@example.com: Permission denied (publickey).";
    expect(told(line, "bash -lc git push 2>&1 | tail -3", 0)).toContain("omega: ");
    expect(told(line, "bash -lc cat ci.log", 0)).toBe(line);
  });

  it("adds nothing to another failure", () => {
    const text = "error: failed to push some refs to 'https://example.com/a.git'\n";
    expect(told(text, "bash -lc git push", 1)).toBe(text);
  });
});

// What the programs print in an isolated command when their sign-in is hidden. All but the last six are from real runs on Linux.
const PROGRAMS: readonly [line: string, says: string, hidden: string][] = [
  [
    "aws s3 ls",
    'aws: [ERROR]: An error occurred (NoCredentials): Unable to locate credentials. You can configure credentials by running "aws login".',
    "AWS sign-in (~/.aws)",
  ],
  [
    "npm publish",
    "npm error code ENEEDAUTH\nnpm error need auth This command requires you to be logged in.",
    "npm sign-in (~/.npmrc)",
  ],
  [
    "gcloud projects list",
    "ERROR: (gcloud.projects.list) You do not currently have an active account selected.",
    "Google Cloud sign-in (~/.config/gcloud)",
  ],
  [
    "gcloud auth list",
    "ERROR: (gcloud.auth.list) Could not create directory [/home/user/.config/gcloud]: Permission denied.",
    "Google Cloud sign-in (~/.config/gcloud)",
  ],
  [
    "kubectl get pods",
    "The connection to the server localhost:8080 was refused - did you specify the right host or port?",
    "Kubernetes sign-in (~/.kube)",
  ],
  [
    "az account show",
    "PermissionError: [Errno 13] Permission denied: '/home/user/.azure'",
    "Azure sign-in (~/.azure)",
  ],
  [
    "az group list",
    "OSError: [Errno 30] Read-only file system: '/home/user/.azure/azureProfile.json'",
    "Azure sign-in (~/.azure)",
  ],
  [
    "firebase deploy",
    "Error: Failed to authenticate, have you run firebase login?",
    "Firebase sign-in (~/.config/configstore)",
  ],
  ["heroku auth:whoami", " \u203a   Error: not logged in", "Heroku sign-in (~/.netrc)"],
  [
    "gh auth status",
    "You are not logged into any GitHub hosts. To log in, run: gh auth login",
    "GitHub sign-in (~/.config/gh)",
  ],
  [
    "terraform init",
    "\u001b[31m\u2502\u001b[0m \u001b[1m\u001b[31mError: \u001b[0m\u001b[1mRequired token could not be found\u001b[0m",
    "Terraform sign-in (~/.terraform.d)",
  ],
  ["terraform plan", "Error: No valid credential sources found", "AWS sign-in (~/.aws)"],
  [
    "twine upload --non-interactive dist/shop.tar.gz",
    "NonInteractive: Credential not found for username.",
    "PyPI sign-in (~/.pypirc)",
  ],
  [
    "cargo publish",
    "error: no token found, please run `cargo login`",
    "crates.io sign-in (~/.cargo/credentials.toml)",
  ],
  [
    "psql -h db.example.com -c 'select 1'",
    "psql: error: fe_sendauth: no password supplied",
    "Postgres sign-in (~/.pgpass)",
  ],
  [
    "docker push ada/shop",
    "denied: requested access to the resource is denied",
    "Docker sign-in (~/.docker/config.json)",
  ],
];

describe("another program whose sign-in is hidden", () => {
  it.each(PROGRAMS)("%s hears which sign-in, and how it works", (line, says, hidden) => {
    const text = told(`${says}\n`, `bash -lc ${line}`, 1);
    expect(text.startsWith(`${says}\n`)).toBe(true);
    expect(text).toContain(
      `omega: your ${hidden} is hidden from commands here, so this cannot sign in`,
    );
    expect(text).toContain(
      "Run it in a terminal of your own, or start Omega with OMEGA_SHELL_CONFINEMENT=off",
    );
    expect(text.match(/omega: /gu)).toHaveLength(1);
    expect(told(says, "bash -lc cat ci.log", 0)).toBe(says);
  });

  it("names only places that the isolation really hides", () => {
    for (const [, , hidden] of PROGRAMS)
      expect(SANDBOX_DEFAULT_HOME_SECRET_PATHS).toContain(/\(~\/(.*)\)/u.exec(hidden)?.[1]);
  });

  it("is told so from a script of the project and behind a pipe too", () => {
    const says = "npm error code ENEEDAUTH\n";
    expect(told(says, "bash -lc ./release.sh", 1)).toContain("your npm sign-in (~/.npmrc)");
    expect(told(says, "bash -lc npm publish 2>&1 | tail -4", 0)).toContain("your npm sign-in");
  });

  it("reads standard output too", () => {
    const stdout = "Error: Failed to authenticate, have you run firebase login?\n";
    const { stderr } = withHiddenSignInNote(
      { exitCode: 2, stdout, stderr: "" },
      "bash -lc firebase deploy",
      "linux",
    );
    expect(stderr.startsWith("omega: your Firebase sign-in")).toBe(true);
  });

  it.each([
    [
      "psql -h 127.0.0.1",
      'WARNING: password file "/home/user/.pgpass" is not a plain file\npsql: error: connection to server at "127.0.0.1", port 5432 failed: Connection refused',
    ],
    [
      "kubectl get pods",
      "The connection to the server 10.0.0.4:6443 was refused - did you specify the right host or port?",
    ],
    ["cat /home/user/.aws/config", "cat: /home/user/.aws/config: Permission denied"],
    ["npm test", "Error: not logged in"],
    [
      "docker pull ubunto",
      "Error response from daemon: pull access denied for ubunto, repository does not exist or may require 'docker login': denied: requested access to the resource is denied",
    ],
    ["vercel ls", "EACCES: permission denied, mkdir '/home/user/.local'"],
    [
      "aws s3 ls",
      "An error occurred (AccessDenied) when calling the ListBuckets operation: Access Denied",
    ],
  ])("adds nothing where something else is the reason: %s", (line, says) => {
    expect(told(says, `bash -lc ${line}`, 1)).toBe(says);
  });

  it("says nothing where macOS lets commands read that place", () => {
    const failed = { exitCode: 1, stdout: "", stderr: "Unable to locate credentials\n" };
    const read = ["/Users/user/.aws"];
    expect(withHiddenSignInNote(failed, "bash -lc aws s3 ls", "darwin", read)).toBe(failed);
    expect(withHiddenSignInNote(failed, "bash -lc aws s3 ls", "darwin").stderr).toContain("~/.aws");
    expect(withHiddenSignInNote(failed, "bash -lc aws s3 ls", "linux", read).stderr).toContain(
      "~/.aws",
    );
  });
});

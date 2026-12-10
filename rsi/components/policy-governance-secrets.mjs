// policy-governance-secrets - the operator's secrets leave this process's environment when this module is evaluated (C3b
// round 3, its second polish). The controller (runtime/omega-matrix.mjs), the fleet (runtime/omega-fleet.mjs) and the
// substrate (runtime/rsi-git-matrix.mjs, which the promote command runs) import it first. It has no imports, so in those
// processes it runs before every other module: only code the command line or NODE_OPTIONS loads first (--import, --require,
// --experimental-loader) runs earlier. So no module a self-edit can change finds OMEGA_OPERATOR_KEY_PASSPHRASE in process.env
// there, and no child they start inherits it. Hard-denied (components/source-path-firewall.mjs), like policy-governance.mjs,
// whose OPERATOR_SECRET_ENV is the same list (scripts/check-rsi-governance.test.mjs (ah) asserts it).
//
// Not covered: the operating system keeps the environment a process started with and shows it to other processes of the
// same OS user (/proc/<pid>/environ on Linux, `ps -E` on macOS). A controller or fleet started with the passphrase keeps it
// readable there whatever this module removes: set it for the operator's commands only.

export const DROPPED_OPERATOR_SECRET_ENV = Object.freeze(["OMEGA_OPERATOR_KEY_PASSPHRASE"]);

for (const key of DROPPED_OPERATOR_SECRET_ENV) delete process.env[key];

// Alone in its module: `delegated-work-git-confinement.ts` needs only this list, and is loaded for every `--help`.
import { CHAT_HOME_SECRET_DIRS } from "../chat/sandbox-policy.js";

/**
 * The home credential paths the kernel denies to member code on macOS. The first four are chat's own list
 * (`CHAT_HOME_SECRET_DIRS` in `chat/sandbox-policy.ts`, documented in chat/approvals-and-safety.md); the rest are
 * the other credential stores of common tools (netrc, Docker, Kubernetes, git, GitHub CLI, npm, PyPI, Azure CLI).
 */
export const SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS: readonly string[] = [
  ...CHAT_HOME_SECRET_DIRS,
  ".netrc",
  ".docker",
  ".kube",
  ".git-credentials",
  ".config/gh",
  ".npmrc",
  ".pypirc",
  ".azure",
];

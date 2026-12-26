import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { allowFolder, reviewFolder } from "./folder-review.js";

/** The person says yes to the folder as it is now, the way every question about a folder keeps it. */
export function trustFolderAsItIs(folder: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const review = reviewFolder(folder);
  recordDirectoryTrustDecision({ ...folder, decision: "trusted", sessionId: "test" });
  allowFolder({ ...folder, review, save: true });
}

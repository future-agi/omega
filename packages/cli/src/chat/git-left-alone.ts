/** What a person reads once when Omega does not use git in a folder that is not trusted, because git could go to another computer from there. */
import { gitInFolder } from "../own-programs.js";

export const GIT_LEFT_ALONE =
  "Omega does not use git in this folder: from here git can go to another computer, where Windows signs in with your name. So /diff has nothing to show; /undo and /rewind work. /trust changes that.";

/** The sentence the first time it holds in this chat, and nothing after that. */
export function saysGitLeftAlone(
  folder: string,
  isAlone: (folder: string) => boolean = (at) => gitInFolder(at) === "closed",
): () => string | undefined {
  let isSaid = false;
  // Asked now, a long look through the project has ended by the time somebody has written a message.
  setImmediate(() => void isAlone(folder));
  return () => {
    if (isSaid || !isAlone(folder)) return undefined;
    isSaid = true;
    return GIT_LEFT_ALONE;
  };
}

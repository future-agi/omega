export const REMOTE_REPO_CODING_DIRECT_REASON =
  "remote repository coding bootstrap should clone and work in the foreground before task-tree/background routing";

export const REMOTE_REPO_CODING_NEXT_ACTION =
  "Remote repository coding task: first clone the named repo with foreground shell tools into an explicit subdirectory, then inspect/edit/test inside that checkout before using task-tree or background lanes.";

const REPO_SLUG = /[a-z0-9_.-]+\/[a-z0-9_.-]+/iu;

export function isRemoteRepoCodingTask(text: string): boolean {
  const normalized = text.toLowerCase();
  const namesRemoteRepo =
    /\bopen[- ]source repo\s+[a-z0-9_.-]+\/[a-z0-9_.-]+\b/iu.test(text) ||
    /\bgithub\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+(?:\.git)?\b/iu.test(text) ||
    (/\bclone it if needed\b/iu.test(text) && REPO_SLUG.test(text));
  if (!namesRemoteRepo) {
    return false;
  }
  return /\b(fix|issue|bug|implement|add|edit|patch|code|test|tests|verify|traceback|notimplementederror)\b/iu.test(normalized);
}

export function isRemoteRepoBootstrapNodeText(text: string): boolean {
  return /\b(clone|checkout|check out|acquire|download|repository source|repo source|source is available|source available)\b/iu.test(text) &&
    /\b(repo|repository|github|checkout|source)\b/iu.test(text);
}

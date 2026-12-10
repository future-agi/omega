// `omega hub`'s options that take a value, as data with no imports: cli-main reads them to skip a value when it scans
// argv, and importing hub-command.ts for them loaded the hub runner and @omega/studio on every start (#12848, startup
// slice 2). hub-command.ts re-exports this set, so its importers are unchanged.
export const VALUE_FLAGS = new Set(["--kind", "--tag", "--from", "--dir", "--live", "--env-file", "--author", "--jobs", "--base", "--pr-author", "--pr-labels", "--out", "--commit", "--registry", "--token-file", "--publisher", "--notes"]);

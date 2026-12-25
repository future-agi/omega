/**
 * The first import of the bin, so it runs before anything is started: on Windows a bare name is then looked for on PATH only, in this process and in the
 * ones Omega starts for itself. A value the person has set stays. Commands of the person and the model do not get it (own-programs.ts).
 */
const PATH_ONLY = "NoDefaultCurrentDirectoryInExePath";
if (process.platform === "win32" && process.env[PATH_ONLY] === undefined)
  process.env[PATH_ONLY] = "omega";
export {};

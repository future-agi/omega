import { existsSync } from "node:fs";
import { afterAll, afterEach } from "vitest";
import {
  absentWatchedDirectories,
  describeHomeWriteViolations,
  installHomeWriteGuard,
  takeHomeWriteViolations
} from "../../scripts/lib/home-write-guard.mjs";

// Tests never write Omega's state under the HOME they started with: a write by this process
// under <HOME>/.omega, or under the OMEGA_HOME or OMEGA_BRAIN_DIR it started with, is refused and fails the test that
// made it; a watched directory that did not exist when the file started and exists after it (a child process wrote
// it) fails the file. A test that needs Omega's home points OMEGA_HOME and OMEGA_BRAIN_DIR at a temporary directory.
// Used by @omega/core and @omega/cli (their vitest.config.ts). See scripts/lib/home-write-guard.mjs.
installHomeWriteGuard();
const absentAtStart = absentWatchedDirectories();
const failOnHomeWrite = (): void => {
  const violations = takeHomeWriteViolations();
  if (violations.length > 0) throw new Error(describeHomeWriteViolations(violations));
};
afterEach(failOnHomeWrite);
afterAll(() => {
  failOnHomeWrite();
  const appeared = absentAtStart.filter((dir) => existsSync(dir));
  if (appeared.length > 0) {
    throw new Error(`A test (or a process it started) created ${appeared.join(", ")}, under the Omega home this test process started with. Point OMEGA_HOME and OMEGA_BRAIN_DIR at a temporary directory in the test.`);
  }
});

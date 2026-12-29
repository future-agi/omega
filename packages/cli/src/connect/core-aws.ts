// Named re-exports, for the reason that core-file-lock.ts gives: `import("@omega/core")` itself would keep every export of
// core in the bundle that people install, and its build refuses some of those modules.
export { awsSharedConfigPaths, resolveAwsCredentials, resolveAwsRegion } from "@omega/core";

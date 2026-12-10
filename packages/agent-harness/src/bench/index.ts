// The bench barrel. (Agent contract types live in ../agent — deliberately not re-exported here,
// so the root barrel can export both sides without TS2308 collisions.)
export * from "./types.js";
export * from "./registry.js";
export * from "./runner.js";
export * from "./normalize.js";
export * from "./score.js";
export * from "./failure-patterns.js";
export * from "./report.js";
export * from "./adapters/index.js";

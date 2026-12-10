import assert from "node:assert/strict";
import test from "node:test";
import { detectStartupSurface } from "./startup-surface.mjs";

test("uses the most recently rendered startup surface", () => {
  assert.equal(detectStartupSurface("trust check\n[r] run reduced\n...\ntype a task, or /help"), "composer");
  assert.equal(detectStartupSurface("type a task\n...\nhow much of this machine may Omega use?\nrun reduced"), "trust");
  assert.equal(detectStartupSurface("trust check\n...\nhow do you want to start?\nquick setup"), "onboarding");
});

test("returns unknown when no startup surface is present", () => {
  assert.equal(detectStartupSurface("loading"), "unknown");
});

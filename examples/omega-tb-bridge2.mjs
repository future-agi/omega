#!/usr/bin/env node
// Compatibility entrypoint for callers that still select omega-tb-bridge2.mjs.
// The maintained TB2 bridge is omega-tb-bridge2-sv.mjs, which wires reusable
// core/bench components instead of carrying a local verifier fork.
import "./omega-tb-bridge2-sv.mjs";

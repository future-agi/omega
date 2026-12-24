import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDockerBackend } from "./docker-backend.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-docker-pieces-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")(
  "live output of a Docker sandbox that arrives in pieces",
  () => {
    it("keeps characters whole on each stream and shows an end inside a character as the result does", async () => {
      const text = "Zürich 咖啡 🏢";
      const bytes = Buffer.concat([Buffer.from(text), Buffer.from([0xe5])]);
      const dockerBin = path.join(dir, "docker");
      // Both streams get the same bytes, one at a time and in turn.
      writeFileSync(
        dockerBin,
        `#!${process.execPath}
const bytes = Buffer.from("${bytes.toString("hex")}", "hex");
let i = 0;
const timer = setInterval(() => {
  if (i === bytes.length) return clearInterval(timer);
  const piece = bytes.subarray(i, ++i);
  process.stdout.write(piece);
  process.stderr.write(piece);
}, 5);
`,
      );
      chmodSync(dockerBin, 0o755);
      const live = { stdout: "", stderr: "" };
      const pieces: string[] = [];

      const result = await createDockerBackend({ dockerBin }).runStreaming!("sandbox-1", {
        script: "true",
        env: {},
        timeoutSec: 30,
        onOutput: ({ stream, data }) => {
          live[stream] += data;
          pieces.push(data);
        },
      });

      const expected = `${text}\uFFFD`;
      expect(live).toEqual({ stdout: expected, stderr: expected });
      expect(result.output).toBe(expected + expected);
      expect(pieces).not.toContain("");
    });
  },
);

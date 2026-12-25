/** Where a program has more than one name, the line is also read with its plain name. That says nothing about where its parts end. */
import { afterEach, expect, it } from "vitest";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
});

const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
  createOmegaWorkerCommandApproval({ command, policy }).decision;

it.each(["linux", "darwin", "win32"])("a here-document ends at its own end word on %s", (name) => {
  Object.defineProperty(process, "platform", { value: name });
  for (const line of [
    "x=$(cat <<EOF\nhello\nEOF\n)\nls",
    "(cat <<EOF\nhi\nEOF\n)",
    "git commit -m \"$(cat <<'EOF'\nfix: it's done\nEOF\n)\"",
    "cat > f <<'EOF'\nhello\nEOF",
  ]) {
    expect(decide(line, { deny: ["touch"] }), line).toBe("allowed");
    expect(decide(line, { requireApprovalFor: ["touch"] }), line).toBe("allowed");
    expect(decide(line, {}), line).toBe("allowed");
  }
});

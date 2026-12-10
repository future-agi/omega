import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const example = new URL("./run-webhooks.ts", import.meta.url);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const preload = new URL("../../_shared/preload.ts", import.meta.url).href;

test("real HTTPS run callbacks require trust and verify failure, cancellation and origin refusal", {
  timeout: 115_000
}, async (t) => {
  assert.ok(existsSync(example), "the runnable run webhooks example must exist");
  try {
    await exec("openssl", ["version"], { timeout: 5_000, maxBuffer: 64 * 1024 });
  } catch {
    t.skip("NOT_RUN: openssl is required to make the local test CA");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-run-webhooks-tls-"));
  try {
    const caFile = join(dir, "ca.pem");
    const certFile = join(dir, "receiver.pem");
    const keyFile = join(dir, "receiver.key");
    const config = join(dir, "ca.cnf");
    const extensions = join(dir, "receiver.ext");
    await writeFile(config, [
      "[req]", "distinguished_name=dn", "[dn]", "[ca]",
      "basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash", ""
    ].join("\n"));
    await writeFile(extensions, [
      "basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth", "subjectAltName=IP:127.0.0.1", ""
    ].join("\n"));
    const openssl = async (args: string[]) => {
      try { await exec("openssl", args, { timeout: 15_000, maxBuffer: 64 * 1024 }); }
      catch { throw new Error("disposable certificate generation failed"); }
    };
    await openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
      "-subj", "/CN=Disposable webhook test CA", "-config", config, "-extensions", "ca",
      "-keyout", join(dir, "ca.key"), "-out", caFile]);
    await openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
      "-subj", "/CN=Loopback webhook receiver", "-config", config,
      "-keyout", keyFile, "-out", join(dir, "receiver.csr")]);
    await openssl(["x509", "-req", "-in", join(dir, "receiver.csr"), "-CA", caFile,
      "-CAkey", join(dir, "ca.key"), "-CAcreateserial", "-days", "1", "-sha256",
      "-extfile", extensions, "-out", certFile]);

    const run = async (trusted: boolean) => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT; // This child prints JSON, not a nested node:test report.
      if (trusted) env.NODE_EXTRA_CA_CERTS = caFile;
      else delete env.NODE_EXTRA_CA_CERTS;
      // Trust must be present before Node starts; passing caFile to main alone grants no trust.
      const source = `
        import { withReplay } from "@omega/core/testing";
        const { main } = await import(${JSON.stringify(example.href)});
        const { result, requests } = await withReplay({ exchanges: [] }, () =>
          main(${JSON.stringify({ caFile, certFile, keyFile })}));
        if (requests.length !== 0) throw new Error("webhook example must not call a model");
        process.stdout.write(JSON.stringify(result) + "\\n");
      `;
      let output: { stdout: string; stderr: string };
      try {
        output = await exec(process.execPath, ["--import", "tsx", "--import", preload,
          "--input-type=module", "-e", source], {
          cwd: repo, env, timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024
        });
      } catch {
        // Do not echo a failed child's potentially credential-bearing output.
        throw new Error(`webhook child did not complete (${trusted ? "trusted" : "untrusted"})`);
      }
      // Both callback credentials are freshly generated 32-byte hex strings, never result fields.
      const text = output.stdout + output.stderr;
      assert.ok(!/[0-9a-f]{64}/i.test(text), "generated callback credentials must not appear in child output");
      assert.ok(!/BEGIN (?:RSA |EC )?PRIVATE KEY|x-receiver-token|x-omega-signature/i.test(text),
        "child output must not contain private keys or raw authentication headers");
      const lines = output.stdout.trim().split("\n");
      assert.equal(lines.length, 1, "the child prints one non-secret JSON line");
      return JSON.parse(lines[0]!);
    };

    const refused = { status: 400, code: "webhook_unavailable" };
    assert.deepEqual(await run(true), {
      delivered: true,
      failed: { event: "run.failed", status: "failed", errorCode: "internal", signatureValid: true, headerValid: true },
      cancelled: { event: "run.failed", status: "cancelled", errorCode: "cancelled", signatureValid: true, headerValid: true },
      refused
    });
    assert.deepEqual(await run(false), {
      delivered: false, failed: null, cancelled: null, refused
    }, "without startup CA trust, neither HTTPS delivery reaches the receiver");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

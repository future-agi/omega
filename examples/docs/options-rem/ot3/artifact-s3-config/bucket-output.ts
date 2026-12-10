// The command behind ArtifactS3Config's output block: it starts the stand-in S3 service on loopback
// (it checks every request's signature and wants a session token), sets the three S3_* variables,
// runs bucket.ts against it, and prints what the service received.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/artifact-s3-config/bucket-output.ts
import { main as example } from "./bucket.ts";
import { STAND_IN_S3, startStandInS3 } from "./s3-stand-in.ts";

const VARIABLES = {
  S3_ACCESS_KEY_ID: STAND_IN_S3.accessKeyId,
  S3_SECRET_ACCESS_KEY: STAND_IN_S3.secretAccessKey,
  S3_SESSION_TOKEN: STAND_IN_S3.sessionToken
} as const;

export async function main() {
  const s3 = await startStandInS3({ sessionToken: STAND_IN_S3.sessionToken });
  const saved = Object.fromEntries(Object.keys(VARIABLES).map((name) => [name, process.env[name]]));
  Object.assign(process.env, VARIABLES);
  try {
    const lines = await example(s3.url);
    const calls = s3.received.map(({ method, search, status }) => `${search ? "LIST" : method} ${status}`);
    console.log(`the service received: ${calls.join(", ")}`);
    const first = s3.received[0]!;
    const scope = /Credential=[^/]+\/\d{8}\/([^,]+),/.exec(String(first.headers.authorization))?.[1];
    const token = first.headers["x-amz-security-token"] === undefined ? "none" : "sent";
    console.log(`signed with <key id>/<date>/${scope}, session token ${token}`);
    console.log(`first key: ${first.path.replace(/[0-9a-f]{64}$/, "<sha256>")}`);
    return { lines, received: s3.received, objects: s3.objects };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await s3.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();

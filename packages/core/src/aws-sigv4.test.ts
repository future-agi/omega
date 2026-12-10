import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyAwsSigV4 } from "../test/bedrock-converse-fake.js";
import { formatAmzDate, awsCanonicalUri, signAwsRequest, type AwsSigV4Request } from "./aws-sigv4.js";

/**
 * AWS's published Signature Version 4 test suite, vendored from botocore (see the fixture's
 * `source` and `notice`). Every case is signed from its raw HTTP request and checked against the
 * canonical request, string to sign and Authorization header AWS publishes for it, so a failure
 * names the stage that drifted.
 */
interface SuiteCase {
  readonly name: string;
  readonly request: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly authorization: string;
  readonly sessionToken?: string;
}

interface Suite {
  readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly region: string;
  readonly service: string;
  readonly date: string;
  readonly cases: readonly SuiteCase[];
}

const SUITE = JSON.parse(
  readFileSync(new URL("../test/fixtures/aws-sigv4-test-suite.json", import.meta.url), "utf8")
) as Suite;

/** Parses a raw `.req` file: request line, headers (folded continuation lines), blank line, body. */
function parseRawRequest(raw: string): AwsSigV4Request {
  const lines = raw.split("\n");
  const requestLine = lines.shift()!;
  const match = /^(\S+) (.*) HTTP\/1\.1$/.exec(requestLine);
  if (match === null) throw new Error(`bad request line: ${requestLine}`);
  const headers: [string, string][] = [];
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0) break;
    if (/^[ \t]/.test(line) && headers.length > 0) {
      const last = headers[headers.length - 1]!;
      last[1] = `${last[1]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    headers.push([line.slice(0, colon), line.slice(colon + 1)]);
  }
  const body = lines.slice(index + 1).join("\n");
  const host = headers.find(([name]) => name.toLowerCase() === "host")?.[1] ?? "";
  return {
    method: match[1]!,
    url: `https://${host}${match[2]!}`,
    headers,
    ...(body.length > 0 ? { body } : {})
  };
}

describe("signAwsRequest against the AWS SigV4 test suite", () => {
  it("vendors the whole published suite", () => {
    expect(SUITE.cases.length).toBe(34);
    expect(SUITE.cases.map((entry) => entry.name)).toContain("get-vanilla");
  });

  for (const entry of SUITE.cases) {
    it(entry.name, () => {
      const signed = signAwsRequest(parseRawRequest(entry.request), {
        credentials: {
          ...SUITE.credentials,
          ...(entry.sessionToken !== undefined ? { sessionToken: entry.sessionToken } : {})
        },
        region: SUITE.region,
        service: SUITE.service,
        date: new Date(SUITE.date)
      });
      expect(signed.canonicalRequest).toBe(entry.canonicalRequest);
      expect(signed.stringToSign).toBe(entry.stringToSign);
      expect(signed.authorization).toBe(entry.authorization);
      expect(signed.headers["x-amz-date"]).toBe("20150830T123600Z");
    });
  }
});

/**
 * The Bedrock fake (`test/bedrock-converse-fake.ts`) checks every signature the provider sends with
 * its own code. Running that check over the same published suite anchors the fake to AWS's values,
 * so the signer and the fake cannot agree on a shared mistake.
 */
describe("the Bedrock fake's own SigV4 check against the AWS SigV4 test suite", () => {
  for (const entry of SUITE.cases) {
    it(`accepts ${entry.name} as published, and refuses it changed`, () => {
      const parsed = parseRawRequest(entry.request);
      const sent = parsed.headers as ReadonlyArray<readonly [string, string]>;
      // A case with a session token sends it, whether or not its raw request lists the header.
      const token = entry.sessionToken !== undefined && !sent.some(([name]) => name.toLowerCase() === "x-amz-security-token")
        ? [["X-Amz-Security-Token", entry.sessionToken] as const]
        : [];
      const request = {
        method: parsed.method,
        url: parsed.url,
        headers: [...sent, ...token, ["Authorization", entry.authorization] as const],
        body: typeof parsed.body === "string" ? parsed.body : ""
      };
      const expected = { credentials: SUITE.credentials, region: SUITE.region, service: SUITE.service };
      const verdict = verifyAwsSigV4(request, expected);
      expect(verdict).toEqual({
        ok: true,
        canonicalRequest: entry.canonicalRequest,
        stringToSign: entry.stringToSign,
        signedHeaders: entry.authorization.split("SignedHeaders=")[1]!.split(",")[0]!.split(";")
      });
      expect(verifyAwsSigV4({ ...request, body: `${request.body}changed` }, expected)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/signature we calculated does not match/)
      });
      const wrongSecret = { ...expected, credentials: { ...SUITE.credentials, secretAccessKey: "not-the-secret" } };
      expect(verifyAwsSigV4(request, wrongSecret)).toMatchObject({ ok: false });
    });
  }
});

describe("signAwsRequest for a non-S3 service", () => {
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };

  it("encodes an already-encoded path a second time, as Bedrock model ids need", () => {
    expect(awsCanonicalUri("/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/converse"))
      .toBe("/model/anthropic.claude-3-5-sonnet-20240620-v1%253A0/converse");
    expect(awsCanonicalUri("/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123%3Ainference-profile%2Fus.x/converse-stream"))
      .toBe("/model/arn%253Aaws%253Abedrock%253Aus-east-1%253A123%253Ainference-profile%252Fus.x/converse-stream");
  });

  it("signs the session token and the payload hash, and never the user agent", () => {
    const signed = signAwsRequest(
      {
        method: "POST",
        url: "https://bedrock-runtime.us-west-2.amazonaws.com/model/meta.llama3-3-70b-instruct-v1%3A0/converse",
        headers: { "content-type": "application/json", "user-agent": "omega" },
        body: "{}"
      },
      {
        credentials: { ...credentials, sessionToken: "session-token" },
        region: "us-west-2",
        service: "bedrock",
        date: new Date("2026-10-02T08:09:10.123Z"),
        contentSha256Header: true
      }
    );
    expect(signed.signedHeaders).toBe("content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token");
    expect(signed.headers).toMatchObject({
      "x-amz-date": "20261002T080910Z",
      "x-amz-security-token": "session-token",
      "x-amz-content-sha256": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
    });
    expect(signed.canonicalRequest.split("\n").slice(0, 3)).toEqual([
      "POST",
      "/model/meta.llama3-3-70b-instruct-v1%253A0/converse",
      ""
    ]);
    expect(signed.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261002\/us-west-2\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/
    );
  });

  it("drops a default port from the signed host and refuses a relative URL or empty keys", () => {
    const signed = signAwsRequest(
      { method: "GET", url: "https://example.amazonaws.com:443/" },
      { credentials, region: "us-east-1", service: "service", date: new Date("2015-08-30T12:36:00Z") }
    );
    expect(signed.canonicalRequest).toContain("host:example.amazonaws.com\n");
    expect(() => signAwsRequest({ method: "GET", url: "/relative" }, {
      credentials, region: "us-east-1", service: "service", date: new Date()
    })).toThrow(/absolute URL/);
    expect(() => signAwsRequest({ method: "GET", url: "https://example.amazonaws.com/" }, {
      credentials: { accessKeyId: "", secretAccessKey: "" }, region: "us-east-1", service: "service", date: new Date()
    })).toThrow(/non-empty accessKeyId/);
  });

  it("formats x-amz-date without milliseconds", () => {
    expect(formatAmzDate(new Date("2015-08-30T12:36:00.999Z"))).toBe("20150830T123600Z");
  });
});

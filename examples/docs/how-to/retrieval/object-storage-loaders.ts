import {
  loadAzureBlobDocuments, loadGcsDocuments, loadObjectStorageDocuments, loadS3Documents,
  type AwsCredentials, type LoadedDocument, type ObjectStorageClient, type ObjectStorageFetch, type ObjectStorageSkip
} from "@omega/core";

/** Load the Markdown and CSV files under `handbook/` in an S3 bucket (or MinIO, R2: add `endpoint`). */
export async function loadFromS3(credentials: AwsCredentials, fetch?: ObjectStorageFetch): Promise<LoadedDocument[]> {
  return loadS3Documents({
    bucket: "kestrel-docs", region: "us-east-1", credentials, ...(fetch === undefined ? {} : { fetch }),
    prefix: "handbook/", extensions: [".md", ".csv"], maxObjects: 200 // (1)
  });
}

/** Load a Cloud Storage bucket with a token that is fetched again for every request. */
export async function loadFromGcs(getAccessToken: () => Promise<string>, fetch?: ObjectStorageFetch): Promise<LoadedDocument[]> {
  return loadGcsDocuments({ bucket: "kestrel-docs", getAccessToken, ...(fetch === undefined ? {} : { fetch }), prefix: "handbook/", extensions: [".md", ".csv"] });
}

/** Load an Azure container with a read-only SAS; the SAS never reaches `metadata.source`. */
export async function loadFromAzure(sasToken: string, skipped: ObjectStorageSkip[], fetch?: ObjectStorageFetch): Promise<LoadedDocument[]> {
  return loadAzureBlobDocuments({
    account: "kestrel", container: "docs", sasToken, ...(fetch === undefined ? {} : { fetch }),
    prefix: "handbook/", onSkip: (skip) => { skipped.push(skip); } // (2)
  });
}

/** Load all three stores and print each document's provider, key and first line. */
export async function main(fetch?: ObjectStorageFetch): Promise<LoadedDocument[]> {
  const skipped: ObjectStorageSkip[] = [];
  const docs = [
    ...await loadFromS3({ accessKeyId: "fixture-key-id", secretAccessKey: "fixture-secret-value" }, fetch),
    ...await loadFromGcs(async () => "fixture-token", fetch),
    ...await loadFromAzure("sv=2023-11-03&sp=rl&sig=fixture", skipped, fetch)
  ];
  for (const doc of docs) console.log(`${String(doc.metadata.provider)} ${String(doc.metadata.key)}: ${doc.pageContent.split("\n")[0]}`);
  console.log(`skipped: ${skipped.map((skip) => `${skip.source} (${skip.reason})`).join(", ")}`);
  return docs;
}

/** The part of a vendor SDK this adapter calls: list one page of keys, read one object. */
export interface SdkBucket {
  listPage(prefix: string, cursor: string | undefined, limit: number): Promise<{ keys: Array<{ name: string; bytes: number }>; cursor?: string }>;
  read(name: string): Promise<Uint8Array>;
}

/** Wrap an SDK bucket as an `ObjectStorageClient`, then load it with the same limits and parsers. */
export async function loadFromSdk(bucket: SdkBucket, label: string): Promise<LoadedDocument[]> {
  const client: ObjectStorageClient = {
    provider: "s3",
    async list({ prefix, token, pageSize }) {
      const page = await bucket.listPage(prefix, token, pageSize);
      return { objects: page.keys.map((key) => ({ key: key.name, size: key.bytes })), ...(page.cursor === undefined ? {} : { nextToken: page.cursor }) };
    },
    get: (key) => bucket.read(key),
    sourceOf: (key) => `${label}/${key}`
  };
  return loadObjectStorageDocuments(client, { extensions: [".md"] });
}

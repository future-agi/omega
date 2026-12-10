// Keep memory on a deployed agent from code: put an item under a namespace and a key, read it back,
// search for it, list the namespaces, then delete it.
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: put an item, then read it back.
export async function putAndGet(client: RemoteAgentClient) {
  const value = { language: "German", channel: "email" };
  const put = await client.store.putItem(["users", "u1"], "preferences", value, {
    ttlSeconds: 30 * 24 * 60 * 60 // (1)
  });
  const item = await client.store.getItem(["users", "u1"], "preferences");
  console.log(item.key, JSON.stringify(item.value));
  return { put, item };
}

// Step 2: search the items in every namespace that starts with "users".
export async function search(client: RemoteAgentClient) {
  const found = await client.store.searchItems(["users"], {
    query: "german", // (1)
    filter: { channel: "email" }, // (2)
    limit: 5
  });
  console.log(found.mode, found.items.map((item) => item.key).join(", "));
  return found;
}

// Step 3: list the namespaces that hold items.
export async function listNamespaces(client: RemoteAgentClient) {
  const namespaces = await client.store.listNamespaces({ prefix: ["users"] });
  console.log(namespaces.map((namespace) => namespace.join("/")).join(", "));
  return namespaces;
}

// Step 4: delete the item.
export async function forget(client: RemoteAgentClient) {
  const deleted = await client.store.deleteItem(["users", "u1"], "preferences");
  console.log("deleted", deleted.deleted);
  return deleted;
}

// Step 5: connect with the deployment's URL and token, then run the steps.
export async function main(
  url = process.env.SUPPORT_BOT_URL ?? "",
  token = process.env.SUPPORT_BOT_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const { put, item } = await putAndGet(client);
  const found = await search(client);
  const namespaces = await listNamespaces(client);
  const deleted = await forget(client);
  return { put, item, found, namespaces, deleted };
}

if (process.argv[1] === import.meta.filename) await main();

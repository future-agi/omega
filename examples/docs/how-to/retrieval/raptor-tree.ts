import {
  buildRaptorTree, createRaptorRetriever, raptorTreeDocs,
  type ModelProvider, type RaptorTree, type RetrieverDocument,
} from "@omega/core";

/** The embedder surface the tree reads: a batch method and the vector length. */
export interface TreeEmbedder {
  dimensions: number;
  embedBatch(texts: readonly string[], kind?: "document" | "query"): Promise<number[][]>;
}

/** Ten chunks about four topics. Each chunk has an `id` that the tree keeps as the leaf's source id. */
export const chunks: RetrieverDocument[] = [
  { id: "cat-1", pageContent: "The cat sleeps most of the day.", metadata: { page: 1 } },
  { id: "cat-2", pageContent: "A kitten learns to jump from the cat.", metadata: { page: 2 } },
  { id: "cat-3", pageContent: "The cat and the dog share one bowl.", metadata: { page: 3 } },
  { id: "dog-1", pageContent: "The dog barks when a stranger arrives.", metadata: { page: 4 } },
  { id: "dog-2", pageContent: "A puppy follows the dog to the park.", metadata: { page: 5 } },
  { id: "car-1", pageContent: "The car needs fuel before the trip.", metadata: { page: 6 } },
  { id: "car-2", pageContent: "A truck follows the car on the highway.", metadata: { page: 7 } },
  { id: "car-3", pageContent: "The car and the truck park at the depot.", metadata: { page: 8 } },
  { id: "plane-1", pageContent: "The plane lands after the truck leaves.", metadata: { page: 9 } },
  { id: "plane-2", pageContent: "A jet takes off from the plane runway.", metadata: { page: 10 } },
];

/** Build the tree: five chunks per cluster, so ten chunks give two summaries and one root. */
export function buildTree(model: ModelProvider, embedder: TreeEmbedder) {
  return buildRaptorTree(chunks, {
    model,
    embedder,
    clusterSize: 5, // (1) a larger cluster is split in two
    maxLevels: 3, // (2) stop at one root or at level 3
    maxCalls: 20, // (3) one model call per cluster per level
  });
}

/** Search the same tree both ways and return the ids of what each mode found. */
export async function search(tree: RaptorTree, embedder: TreeEmbedder, query: string) {
  const collapsed = createRaptorRetriever(tree, { embedder, mode: "collapsed", k: 3 });
  const traversal = createRaptorRetriever(tree, { embedder, mode: "tree_traversal", branchK: 1, k: 5 });
  const label = (docs: { id?: string; metadata: Record<string, unknown> }[]) =>
    docs.map((doc) => `${doc.id}@${String(doc.metadata.raptor_level)}`).join(", ");
  return { collapsed: label(await collapsed.invoke(query)), traversal: label(await traversal.invoke(query)) };
}

/** Build, search and print, and return what a vector store would receive. */
export async function main(model: ModelProvider, embedder: TreeEmbedder) {
  const { tree, calls } = await buildTree(model, embedder);
  console.log(`levels: ${tree.levels}, nodes: ${tree.nodes.length}, model calls: ${calls}`);
  const found = await search(tree, embedder, "cat kitten dog puppy");
  console.log(`collapsed: ${found.collapsed}`);
  console.log(`tree traversal: ${found.traversal}`);
  return { tree, found, docs: raptorTreeDocs(tree) };
}

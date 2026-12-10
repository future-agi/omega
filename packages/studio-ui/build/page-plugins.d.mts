import type { Plugin } from "esbuild";
export declare const scriptRunBarrelPlugin: Plugin;
export declare const pureVendorTables: Plugin;
export declare const PRUNED_CLIENT_METHODS: ReadonlyArray<string>;
export declare const INLINED_WORKSPACE_SUBCHUNKS: Readonly<Record<string, ReadonlyArray<string>>>;
export declare function prunedClientMethods(srcDir: string): Plugin;
export declare function inlineWorkspaceSubchunks(packageRoot: string): Plugin;

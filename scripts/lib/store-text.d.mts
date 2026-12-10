// Types for store-text.mjs (plain JavaScript so vitest, node:test examples and cookbook tests load it without a build).
// The parsed values are `any`, as from JSON.parse.
type Env = Readonly<Record<string, string | undefined>>;
export declare function decodeStoreFileText(text: string, env?: Env): string;
export declare function isEncryptedStoreFileText(text: string): boolean;
export declare function readStoreFileSync(file: string, env?: Env): string;
export declare function readStoreFile(file: string, env?: Env): Promise<string>;
export declare function readStoreJsonSync(file: string, env?: Env): any;
export declare function readStoreJson(file: string, env?: Env): Promise<any>;
export declare function writeStoreFileSync(file: string, text: string, env?: Env): void;
export declare function writeStoreFile(file: string, text: string, env?: Env): Promise<void>;

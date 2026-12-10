// This is a synthetic identity fixture, not an integration with an SDK.
export let constructions = 0;
export class NativeAgent {
  constructor() { constructions++; }
}
export const notAnAgent = { constructor: { name: 'NativeAgent' } };

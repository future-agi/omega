import { appendFileSync } from 'node:fs';

const importEnvNames = Object.keys(process.env).filter(name => /^(?:FI_|OMEGA_|PYTHON)/i.test(name)).sort();

export function invoke(body) {
  appendFileSync('invocations.txt', 'invoked\n');
  switch (body.input?.mode) {
    case 'undefined': return undefined;
    case 'nan': return { value: NaN };
    case 'infinity': return { value: Infinity };
    case 'bigint': return { value: 1n };
    case 'cycle': { const value = {}; value.self = value; return value; }
    case 'function': return { value() {} };
    case 'class': return new (class Output { value = 1; })();
    case 'throw': throw new Error('fixture-private-detail');
    case 'reject': return Promise.reject(new Error('fixture-private-detail'));
    case 'env-names': return { atImport: importEnvNames,
      atRun: Object.keys(process.env).filter(name => /^(?:FI_|OMEGA_|PYTHON)/i.test(name)).sort() };
    case 'change-controls':
      process.env.OMEGA_BRIDGE_TOKEN = 'changed-synthetic-control';
      process.env.OMEGA_BRIDGE_PORT = '1';
      process.env.OMEGA_BRIDGE_DATA = '/unusable-synthetic-path';
      return body;
    default: return body;
  }
}
export const notCallable = 42;

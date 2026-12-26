/**
 * `value` in a command that a person copies: as it is when it is one plain word, which no shell reads as something else, else
 * `stands`, a word in capitals. The rule of the CLI's copy-line.ts.
 */
export const wordToCopy = (value: string, stands: string): string =>
  /^[A-Za-z0-9_+:./][A-Za-z0-9_@+=:./-]{0,255}$/.test(value) ? value : stands;

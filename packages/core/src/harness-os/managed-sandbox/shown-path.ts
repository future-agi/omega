/** A file path for a message of one line: control characters and backslashes are escaped, any other path is as it is. */
export function shownPath(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/g, (char) =>
    char === "\\" ? "\\\\" : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

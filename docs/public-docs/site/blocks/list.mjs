/**
 * @module blocks/list
 *
 * Bullet (`-`, `*`) and ordered (`1.`) lists, with one level of nesting by
 * indentation (two or more spaces). A wrapped continuation line joins the previous
 * item. An indented fence or comment ends the list, so the loop renders it next.
 */

const ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;

function renderList(items, ordered, inline) {
  const tag = ordered ? "ol" : "ul";
  const body = items
    .map((item) => {
      const nested = item.children.length > 0 ? renderList(item.children, item.childrenOrdered, inline) : "";
      return `<li>${inline(item.text)}${nested}</li>`;
    })
    .join("");
  return `<${tag}>${body}</${tag}>`;
}

export const block = {
  name: "list",
  order: 70,
  read({ lines, index, line, inline }) {
    const listMatch = ITEM.exec(line);
    if (!listMatch) return null;
    const ordered = /\d/.test(listMatch[2]);
    const items = [];
    let at = index;
    while (at < lines.length) {
      const current = lines[at];
      const match = ITEM.exec(current);
      if (!match) {
        // An indented fence or comment ends the list; the loop renders it next.
        if (/^\s*(```|~~~|<!--)/.test(current)) break;
        // A wrapped continuation line belongs to the previous item.
        if (current.trim() !== "" && /^\s{2,}\S/.test(current) && items.length > 0) {
          const target = items[items.length - 1];
          const sink = target.children.length > 0 ? target.children[target.children.length - 1] : target;
          sink.text += ` ${current.trim()}`;
          at += 1;
          continue;
        }
        break;
      }
      const indent = match[1].length;
      const item = { text: match[3], children: [], childrenOrdered: false };
      if (indent >= 2 && items.length > 0) {
        const parent = items[items.length - 1];
        parent.childrenOrdered = /\d/.test(match[2]);
        parent.children.push(item);
      } else {
        items.push(item);
      }
      at += 1;
    }
    return { html: renderList(items, ordered, inline), next: at };
  }
};

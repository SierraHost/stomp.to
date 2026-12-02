/**
 * Indents server-rendered HTML so "view source" is readable. Only whitespace between block-level
 * elements changes, which browsers ignore; a block holding only text and inline elements stays on one
 * line exactly as rendered, so text spacing (and white-space: pre-line) is untouched. The contents of
 * script, style, textarea and pre keep their own lines, re-indented (textarea and pre not at all).
 */

const BLOCK = new Set([
  "html", "head", "body", "meta", "link", "title", "style", "script", "noscript", "main", "section", "article", "header", "footer",
  "nav", "aside", "div", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "p", "form", "fieldset", "table", "thead", "tbody",
  "tfoot", "tr", "th", "td", "select", "option", "details", "summary", "figure", "figcaption", "blockquote", "dl", "dt", "dd", "hr",
  "label",
]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Elements whose content is not HTML and is copied through. */
const RAW = new Set(["script", "style", "textarea", "pre", "title"]);
/** Raw elements whose own line breaks matter to the page. */
const VERBATIM = new Set(["textarea", "pre"]);

type Node = { kind: "text"; text: string } | { kind: "el"; name: string; open: string; close: string; children: Node[] } | { kind: "other"; text: string };

/** Reads one tag starting at `i` (which points at "<"); quoted attribute values may contain ">". */
function readTag(html: string, i: number): number {
  let quote: string | null = null;
  for (let j = i + 1; j < html.length; j++) {
    const ch = html[j];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return j + 1;
  }
  return html.length;
}

function parse(html: string): Node[] {
  const root: Node[] = [];
  const stack: { name: string; children: Node[]; node: Node & { kind: "el" } }[] = [];
  const add = (n: Node) => (stack.length ? stack[stack.length - 1]!.children : root).push(n);
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      add({ kind: "text", text: html.slice(i) });
      break;
    }
    if (lt > i) add({ kind: "text", text: html.slice(i, lt) });
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt);
      const stop = end < 0 ? html.length : end + 3;
      add({ kind: "other", text: html.slice(lt, stop) });
      i = stop;
      continue;
    }
    const end = readTag(html, lt);
    const tag = html.slice(lt, end);
    i = end;
    if (tag.startsWith("<!") || tag.startsWith("<?")) {
      add({ kind: "other", text: tag });
      continue;
    }
    const closing = tag.startsWith("</");
    const name = (tag.match(/^<\/?\s*([a-zA-Z][\w:-]*)/)?.[1] ?? "").toLowerCase();
    if (!name) {
      add({ kind: "text", text: tag });
      continue;
    }
    if (closing) {
      const at = stack.map((s) => s.name).lastIndexOf(name);
      if (at < 0) continue; // stray closing tag: drop it, as browsers do
      while (stack.length > at + 1) stack.pop();
      stack.pop()!.node.close = tag;
      continue;
    }
    const node: Node & { kind: "el" } = { kind: "el", name, open: tag, close: "", children: [] };
    add(node);
    if (VOID.has(name) || tag.endsWith("/>")) continue;
    if (RAW.has(name)) {
      const closeAt = html.toLowerCase().indexOf(`</${name}`, i);
      const stop = closeAt < 0 ? html.length : closeAt;
      if (stop > i) node.children.push({ kind: "text", text: html.slice(i, stop) });
      const closeEnd = closeAt < 0 ? html.length : readTag(html, closeAt);
      node.close = html.slice(stop, closeEnd);
      i = closeEnd;
      continue;
    }
    stack.push({ name, children: node.children, node });
  }
  return root;
}

const isBlock = (n: Node) => n.kind === "el" && BLOCK.has(n.name);
const hasBlockChild = (n: Node & { kind: "el" }) => !RAW.has(n.name) && n.children.some(isBlock);

function inline(nodes: Node[]): string {
  return nodes.map((n) => (n.kind === "el" ? n.open + inline(n.children) + n.close : n.text)).join("");
}

function reindent(text: string, pad: string): string {
  const lines = text.replace(/^\n+|\s+$/g, "").split("\n");
  const common = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
  return lines.map((l) => (l.trim() ? pad + l.slice(Number.isFinite(common) ? common : 0) : "")).join("\n");
}

/** One declaration per line, one rule per block; nested @media blocks indented. */
export function prettyCss(css: string): string {
  const out: string[] = [];
  let depth = 0;
  let buf = "";
  let quote: string | null = null;
  let parens = 0;
  const line = (text: string) => out.push("  ".repeat(depth) + text);
  const declaration = (text: string) => {
    const at = text.indexOf(":");
    return at < 0 ? text : `${text.slice(0, at).trim()}: ${text.slice(at + 1).trim()}`;
  };
  for (const ch of css) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === "(") {
      parens++;
      buf += ch;
    } else if (ch === ")") {
      parens--;
      buf += ch;
    } else if (ch === "{" && parens === 0) {
      line(`${buf.trim().replace(/\s*,\s*/g, ", ").replace(/\s+/g, " ")} {`);
      depth++;
      buf = "";
    } else if (ch === ";" && parens === 0) {
      if (buf.trim()) line(depth > 0 ? `${declaration(buf.trim())};` : `${buf.trim()};`);
      buf = "";
    } else if (ch === "}" && parens === 0) {
      if (buf.trim()) line(`${declaration(buf.trim())};`);
      buf = "";
      depth = Math.max(0, depth - 1);
      line("}");
      if (depth === 0) out.push("");
    } else buf += ch === "\n" ? " " : ch;
  }
  if (buf.trim()) line(buf.trim());
  return out.join("\n").trim();
}

function rawContent(name: string, open: string, content: string): string {
  if (name === "style") return prettyCss(content);
  if (name === "script" && /application\/(ld\+)?json/.test(open)) {
    try {
      return JSON.stringify(JSON.parse(content), null, 2).replace(/</g, "\\u003c");
    } catch {
      return content;
    }
  }
  return content;
}

function print(nodes: Node[], depth: number, out: string[]) {
  const pad = "  ".repeat(depth);
  let run: Node[] = [];
  const flush = () => {
    const text = inline(run).trim();
    if (text) out.push(pad + text);
    run = [];
  };
  for (const n of nodes) {
    // Comments stay inline (Cloudflare's <!--email_off--> markers wrap inline text); the doctype gets its own line.
    if (n.kind === "other" && /^<!doctype/i.test(n.text)) {
      flush();
      out.push(pad + n.text.trim());
      continue;
    }
    if (!isBlock(n) || n.kind !== "el") {
      run.push(n);
      continue;
    }
    flush();
    const raw = n.children[0]?.kind === "text" ? n.children[0].text : "";
    const content = RAW.has(n.name) && !VERBATIM.has(n.name) ? rawContent(n.name, n.open, raw) : raw;
    if (RAW.has(n.name) && !VERBATIM.has(n.name) && content.includes("\n")) {
      out.push(pad + n.open, reindent(content, pad + "  "), pad + n.close);
    } else if (hasBlockChild(n)) {
      out.push(pad + n.open);
      print(n.children, depth + 1, out);
      if (n.close) out.push(pad + n.close);
    } else {
      out.push(pad + n.open + inline(n.children) + n.close);
    }
  }
  flush();
}

export function prettyHtml(html: string): string {
  const out: string[] = [];
  print(parse(html), 0, out);
  return out.join("\n") + "\n";
}

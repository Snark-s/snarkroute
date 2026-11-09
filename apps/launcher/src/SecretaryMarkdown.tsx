import type { ReactNode } from "react";

/** Small, escaped Markdown view. Raw HTML and unsafe link schemes are always plain text. */
function inline(value: string): ReactNode[] {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|\[[^\]\n]+\]\([^\s)]+\)|https?:\/\/[^\s<>]+)/g;
  const nodes: ReactNode[] = []; let start = 0;
  for (const match of value.matchAll(pattern)) {
    const index = match.index!; if (index > start) nodes.push(value.slice(start, index));
    const token = match[0], key = `${index}:${token}`;
    if (token.startsWith("`")) nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    else if (token.startsWith("**") || token.startsWith("__")) nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith("*")) nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/), href = link?.[2] ?? token;
      nodes.push(/^(https?:\/\/|\/api\/)/i.test(href) ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{link?.[1] ?? token}</a> : token);
    }
    start = index + token.length;
  }
  if (start < value.length) nodes.push(value.slice(start));
  return nodes;
}
export function SecretaryMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n"), nodes: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith("```")) {
      const code: string[] = []; const key = i++; while (i < lines.length && !lines[i].startsWith("```")) code.push(lines[i++]); i++;
      nodes.push(<pre key={key}><code>{code.join("\n")}</code></pre>); continue;
    }
    if (/^#{1,6}\s/.test(line)) { nodes.push(<h4 key={i}>{inline(line.replace(/^#{1,6}\s+/, ""))}</h4>); i++; continue; }
    if (/^>\s?/.test(line)) { nodes.push(<blockquote key={i}>{inline(line.replace(/^>\s?/, ""))}</blockquote>); i++; continue; }
    if (/^\s*([-*+]\s|\d+\.\s)/.test(line)) {
      const ordered = /^\s*\d+\./.test(line), key = i, entries: ReactNode[] = [];
      while (i < lines.length && (ordered ? /^\s*\d+\.\s/ : /^\s*[-*+]\s/).test(lines[i])) { entries.push(<li key={i}>{inline(lines[i].replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""))}</li>); i++; }
      nodes.push(ordered ? <ol key={key}>{entries}</ol> : <ul key={key}>{entries}</ul>); continue;
    }
    const paragraph: string[] = [line], key = i++;
    while (i < lines.length && lines[i].trim() && !/^(?:```|#{1,6}\s|>|\s*[-*+]\s|\s*\d+\.\s)/.test(lines[i])) paragraph.push(lines[i++]);
    nodes.push(<p key={key}>{inline(paragraph.join("\n"))}</p>);
  }
  return <div className="secretaryMarkdown">{nodes}</div>;
}

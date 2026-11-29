/**
 * A small, safe Markdown renderer for the AI Director's replies. It builds React elements directly (never innerHTML),
 * so model output cannot inject markup. Covers what the Director writes: headings, paragraphs, bullet and numbered
 * lists (nested by indent), task boxes, fenced code with a copy button, inline code, bold, italic, strikethrough,
 * links (http, https, mailto and in-project film.html links only), blockquotes, rules and GitHub tables.
 */
import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'para'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'table'; head: string[]; align: Array<'left' | 'right' | 'center' | null>; rows: string[][] }
  | { kind: 'rule' };

interface ListItem { text: string; checked: boolean | null; children: Block[] }

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const indentOf = (line: string) => line.match(/^\s*/)?.[0].replace(/\t/g, '    ').length ?? 0;
const splitRow = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[2];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++]);
      i++; // closing fence (or end of a still-streaming reply)
      blocks.push({ kind: 'code', lang: fence[3], text: body.join('\n') });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) { blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] }); i++; continue; }
    if (RULE.test(line)) { blocks.push({ kind: 'rule' }); i++; continue; }

    if (line.trimStart().startsWith('>')) {
      const body: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('>')) body.push(lines[i++].trimStart().replace(/^>\s?/, ''));
      blocks.push({ kind: 'quote', blocks: parseBlocks(body.join('\n')) });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      blocks.push({ kind: 'table', head, align, rows });
      continue;
    }

    const first = line.match(LIST_ITEM);
    if (first) {
      const baseIndent = indentOf(line);
      const ordered = /\d/.test(first[2]);
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_ITEM);
        if (m && indentOf(lines[i]) === baseIndent && /\d/.test(m[2]) === ordered) {
          let text = m[3];
          let checked: boolean | null = null;
          const task = text.match(/^\[([ xX])\]\s+(.*)$/);
          if (task) { checked = task[1] !== ' '; text = task[2]; }
          i++;
          const childLines: string[] = [];
          const textLines = [text];
          while (i < lines.length) {
            const next = lines[i];
            if (!next.trim()) {
              /* a blank line ends the item unless more indented content follows */
              if (i + 1 < lines.length && indentOf(lines[i + 1]) > baseIndent && lines[i + 1].trim()) { childLines.push(''); i++; continue; }
              break;
            }
            if (indentOf(next) > baseIndent) {
              if (!childLines.length && !LIST_ITEM.test(next) && !FENCE.test(next)) textLines.push(next.trim());
              else childLines.push(next.slice(Math.min(indentOf(next), baseIndent + 2)));
              i++;
              continue;
            }
            if (LIST_ITEM.test(next) || FENCE.test(next) || HEADING.test(next) || next.trimStart().startsWith('>')) break;
            textLines.push(next.trim()); // lazy continuation
            i++;
          }
          items.push({ text: textLines.join(' '), checked, children: childLines.length ? parseBlocks(childLines.join('\n')) : [] });
          continue;
        }
        if (!lines[i].trim() && i + 1 < lines.length) {
          const after = lines[i + 1].match(LIST_ITEM);
          if (after && indentOf(lines[i + 1]) === baseIndent && /\d/.test(after[2]) === ordered) { i++; continue; }
        }
        break;
      }
      blocks.push({ kind: 'list', ordered, start: ordered ? parseInt(first[2], 10) || 1 : 1, items });
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !LIST_ITEM.test(lines[i])
      && !RULE.test(lines[i]) && !lines[i].trimStart().startsWith('>')
      && !(lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))) {
      para.push(lines[i++]);
    }
    blocks.push({ kind: 'para', text: para.join('\n') });
  }
  return blocks;
}

function safeHref(href: string): string | null {
  const h = href.trim();
  if (/^(https?:|mailto:)/i.test(h)) return h;
  return null;
}

/** Inline Markdown: code, links, bold, italic, strikethrough, autolinks and hard line breaks. */
function renderInline(text: string, key = 'i', onFilmLink?: (href: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|(?<![\w*])\*(?!\s)([^*]+?)\*(?![\w*])|(?<![\w_])_(?!\s)([^_]+?)_(?![\w_])|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|( {2,}|\\)\n|(?<![\w/.])(film\.html#[\w=.,&-]*[\w])/g;
  let last = 0;
  let n = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[2] !== undefined) {
      const code = m[2].trim();
      const filmRef = /^film\.html#/.test(code) && onFilmLink;
      out.push(filmRef
        ? <button key={k} type="button" onClick={() => onFilmLink!(code)} className="fillim-md-code fillim-md-filmlink" title="Show in the film">{code}</button>
        : <code key={k} className="fillim-md-code">{code}</code>);
    } else if (m[3] !== undefined) {
      const href = m[4];
      const safe = safeHref(href);
      if (/^film\.html#/.test(href) && onFilmLink) {
        out.push(<button key={k} type="button" onClick={() => onFilmLink(href)} className="fillim-md-link" title={href}>{renderInline(m[3], k, onFilmLink)}</button>);
      } else if (safe) {
        out.push(<a key={k} href={safe} target="_blank" rel="noreferrer noopener" className="fillim-md-link">{renderInline(m[3], k, onFilmLink)}</a>);
      } else {
        out.push(<span key={k}>{renderInline(m[3], k, onFilmLink)}</span>);
      }
    } else if (m[5] !== undefined || m[6] !== undefined) {
      out.push(<strong key={k} className="font-bold">{renderInline(m[5] ?? m[6], k, onFilmLink)}</strong>);
    } else if (m[7] !== undefined) {
      out.push(<s key={k}>{renderInline(m[7], k, onFilmLink)}</s>);
    } else if (m[8] !== undefined || m[9] !== undefined) {
      out.push(<em key={k}>{renderInline(m[8] ?? m[9], k, onFilmLink)}</em>);
    } else if (m[10] !== undefined) {
      out.push(<a key={k} href={m[10]} target="_blank" rel="noreferrer noopener" className="fillim-md-link break-all">{m[10]}</a>);
    } else if (m[12] !== undefined) {
      out.push(onFilmLink
        ? <button key={k} type="button" onClick={() => onFilmLink(m![12])} className="fillim-md-code fillim-md-filmlink" title="Show in the film">{m[12]}</button>
        : <code key={k} className="fillim-md-code">{m[12]}</code>);
    } else {
      out.push(<br key={k} />);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  /* soft line breaks inside a paragraph read as spaces, as in GitHub */
  return out.map((part) => (typeof part === 'string' ? part.replace(/\n/g, ' ') : part));
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };
  return (
    <div className="fillim-md-pre group">
      <div className="flex items-center justify-between border-b border-[#f6eae6]/15 px-2.5 py-1">
        <span className="fillim-mono text-[10.5px] uppercase tracking-wide text-[#f6eae6]/60">{lang || 'code'}</span>
        <button type="button" onClick={copy} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#f6eae6]/75 hover:bg-[#f6eae6]/10 hover:text-[#f6eae6]" aria-label="Copy code">
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5"><code>{text}</code></pre>
    </div>
  );
}

function renderBlocks(blocks: Block[], key: string, onFilmLink?: (href: string) => void): ReactNode[] {
  return blocks.map((b, idx) => {
    const k = `${key}.${idx}`;
    switch (b.kind) {
      case 'heading': {
        const cls = b.level <= 2 ? 'text-[15px] font-bold' : 'text-[13.5px] font-bold';
        return <div key={k} role="heading" aria-level={b.level} className={`${cls} mt-1 leading-snug`}>{renderInline(b.text, k, onFilmLink)}</div>;
      }
      case 'para':
        return <p key={k}>{renderInline(b.text, k, onFilmLink)}</p>;
      case 'code':
        return <CodeBlock key={k} lang={b.lang} text={b.text} />;
      case 'rule':
        return <hr key={k} className="border-[#191918]/15" />;
      case 'quote':
        return <blockquote key={k} className="space-y-2 border-l-2 border-[#087774] pl-3 text-[#3b3936]">{renderBlocks(b.blocks, k, onFilmLink)}</blockquote>;
      case 'table':
        return (
          <div key={k} className="overflow-x-auto rounded-lg border border-[#191918]/20">
            <table className="w-full border-collapse text-[12.5px]">
              <thead className="bg-[#191918]/[0.06]">
                <tr>{b.head.map((h, c) => <th key={c} style={{ textAlign: b.align[c] ?? 'left' }} className="border-b border-[#191918]/20 px-2 py-1 font-semibold">{renderInline(h, `${k}h${c}`, onFilmLink)}</th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r} className="border-b border-[#191918]/10 last:border-0">
                    {b.head.map((_, c) => <td key={c} style={{ textAlign: b.align[c] ?? 'left' }} className="px-2 py-1 align-top">{renderInline(row[c] ?? '', `${k}r${r}c${c}`, onFilmLink)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'list': {
        const items = b.items.map((it, j) => (
          <li key={j} className={it.checked !== null ? 'list-none -ml-4 flex gap-1.5' : ''}>
            {it.checked !== null && <input type="checkbox" checked={it.checked} readOnly disabled className="mt-[3px] accent-[#087774]" />}
            <div className="space-y-1.5">
              <div>{renderInline(it.text, `${k}-${j}`, onFilmLink)}</div>
              {it.children.length > 0 && renderBlocks(it.children, `${k}-${j}c`, onFilmLink)}
            </div>
          </li>
        ));
        return b.ordered
          ? <ol key={k} start={b.start} className="list-decimal space-y-1 pl-5 marker:text-[#4a4744]">{items}</ol>
          : <ul key={k} className="list-disc space-y-1 pl-5 marker:text-[#ca281b]">{items}</ul>;
      }
    }
  });
}

export function Markdown({ text, onFilmLink }: { text: string; onFilmLink?: (href: string) => void }) {
  return <div className="fillim-md space-y-2 break-words">{renderBlocks(parseBlocks(text), 'm', onFilmLink)}</div>;
}

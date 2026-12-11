import { marked, type Token, type Tokens } from "marked";
import type { MessageEntity } from "grammy/types";


export function formatTelegram(markdown: string) {
  let text = "";
  const entities: MessageEntity[] = [];
  function styled(style: Omit<MessageEntity, "offset" | "length"> & { url?: string; language?: string }, write: () => void) {
    const offset = text.length;
    write();
    const length = text.length - offset;
    if (length) entities.push({ ...style, offset, length } as MessageEntity);
  }
  function render(tokens: Token[]) {
    for (const token of tokens) {
      switch (token.type) {
        case "space": break;
        case "heading":
          styled({ type: "bold" }, () => { text += token.text; });
          text += "\n\n";
          break;
        case "paragraph": render(token.tokens ?? []); text += "\n\n"; break;
        case "strong": styled({ type: "bold" }, () => render(token.tokens ?? [])); break;
        case "em": styled({ type: "italic" }, () => render(token.tokens ?? [])); break;
        case "del": styled({ type: "strikethrough" }, () => render(token.tokens ?? [])); break;
        case "codespan": styled({ type: "code" }, () => { text += token.text; }); break;
        case "code":
          styled({ type: "pre", language: token.lang?.match(/^[\w+-]+/)?.[0] }, () => { text += token.text; });
          text += "\n\n";
          break;
        case "link":
          if (/^https?:\/\//i.test(token.href)) {
            styled({ type: "text_link", url: token.href }, () => render(token.tokens ?? []));
          } else {
            render(token.tokens ?? []);
            if (token.text !== token.href) text += ` (${token.href})`;
          }
          break;
        case "list":
          (token as Tokens.List).items.forEach((item, i) => {
            text += token.ordered ? `${Number(token.start) + i}. ` : "• ";
            if (item.task) text += item.checked ? "☑ " : "☐ ";
            render(item.tokens);
            if (!text.endsWith("\n")) text += "\n";
          });
          text += "\n";
          break;
        case "text":
          if (token.tokens) render(token.tokens ?? []);
          else text += token.text;
          break;
        case "br": text += "\n"; break;
        default: text += token.raw; break;
      }
    }
  }
  render(marked.lexer(markdown));
  const trimmed = text.trimEnd();
  if (!trimmed.trim()) return { text: markdown, entities: [] };
  const valid = entities
    .map((entity) => ({ ...entity, length: Math.min(entity.length, trimmed.length - entity.offset) }))
    .filter((entity) => entity.length > 0)
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
  // Telegram forbids formatting entities intersecting inline or fenced code.
  const code = valid.filter((entity) => entity.type === "code" || entity.type === "pre");
  return {
    text: trimmed,
    entities: valid.filter((entity) => code.includes(entity) || !code.some((span) =>
      span.offset < entity.offset + entity.length && entity.offset < span.offset + span.length)),
  };
}

export function splitFormattedTelegram(markdown: string, limit = 3900) {
  const { text, entities } = formatTelegram(markdown);
  const chunks: ReturnType<typeof formatTelegram>[] = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + limit, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline > offset + limit / 2) end = newline + 1;
      if (/^[\uDC00-\uDFFF]$/.test(text[end])) end--;
    }
    const chunkEntities = entities.flatMap((entity) => {
      const start = Math.max(offset, entity.offset);
      const stop = Math.min(end, entity.offset + entity.length);
      return stop > start ? [{ ...entity, offset: start - offset, length: stop - start }] : [];
    });
    chunks.push({ text: text.slice(offset, end), entities: chunkEntities });
    offset = end;
  }
  return chunks;
}

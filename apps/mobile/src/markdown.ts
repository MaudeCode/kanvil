import { Tokenizer, type Token } from "marked";
const inlineOf = (token?: Token) => (token && "tokens" in token ? token.tokens : undefined);
// The native parser drops marked's task checkbox tokens, so a task item's text starts with a
// ballot box instead. Working on parsed list items leaves task syntax inside code as written.
class TaskTokenizer extends Tokenizer {
  override list(src: string) {
    const list = super.list(src);
    for (const item of list?.items ?? []) {
      const owner = item.tokens[0]?.type === "checkbox" ? item.tokens : inlineOf(item.tokens[0]);
      if (owner?.[0]?.type !== "checkbox") continue;
      owner.shift();
      const inline = inlineOf(item.tokens[0]);
      const queued = this.lexer.inlineQueue.find((entry) => entry.tokens === inline);
      if (queued) queued.src = `${item.checked ? "☑" : "☐"} ${queued.src}`;
    }
    return list;
  }
}
export const markdownTokenizer = new TaskTokenizer();

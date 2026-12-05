import { lexer, type Token } from "marked";
import { expect, it } from "vite-plus/test";
import { markdownTokenizer } from "./markdown.ts";

const text = (tokens: Token[]): string[] =>
  tokens.flatMap((token) =>
    token.type === "list"
      ? token.items.flatMap((item: { tokens: Token[] }) => text(item.tokens))
      : "tokens" in token && token.tokens
        ? [text(token.tokens).join("")]
        : "text" in token
          ? [String(token.text)]
          : [],
  );

it("starts task items with a ballot box and leaves task syntax in code as written", () => {
  const tokens = lexer(
    "- [ ] open\n- [x] **done**\n\n1. [ ] loose\n\n2. plain\n\n```md\n- [ ] example\n```\n",
    { gfm: true, tokenizer: markdownTokenizer },
  );
  expect(text(tokens)).toEqual(["☐ open", "☑ done", "☐ loose", "plain", "- [ ] example"]);
});

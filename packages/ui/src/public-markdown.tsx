import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "cn";

const allowedPublicElements: readonly string[] = [
  "p",
  "br",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "a",
  "hr",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
];

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Allows only explicit http(s) URLs without embedded credentials. Rejects javascript:, data:,
// vbscript:, file:, mention:, relative paths, and protocol-relative URLs.
export function safePublicMarkdownUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed) || /\s/.test(trimmed)) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  if (parsed.username !== "" || parsed.password !== "") return "";
  return parsed.href;
}

const publicMarkdownComponents: Components = {
  p: ({ children }) => (
    <p dir="auto" className="my-2 first:mt-0 last:mb-0">
      {children}
    </p>
  ),
  ul: ({ children }) => (
    <ul className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>
  ),
  li: ({ children }) => (
    <li dir="auto" className="leading-relaxed">
      {children}
    </li>
  ),
  blockquote: ({ children }) => (
    <blockquote
      dir="auto"
      className="my-2.5 border-l-2 border-border pl-3.5 text-muted-foreground first:mt-0 last:mb-0"
    >
      {children}
    </blockquote>
  ),
  pre: ({ children }) => (
    <pre className="my-2.5 overflow-x-auto rounded-md bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground first:mt-0 last:mb-0 [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-xs">
      {children}
    </pre>
  ),
  code: ({ children, className }) => {
    const isBlock = Boolean(className?.includes("language-"));
    return isBlock ? (
      <code className="font-mono text-xs">{children}</code>
    ) : (
      <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.875em] text-foreground">
        {children}
      </code>
    );
  },
  hr: () => <hr className="my-3 border-border" />,
  table: ({ children }) => (
    <div className="my-2.5 overflow-x-auto first:mt-0 last:mb-0">
      <table className="w-auto border-collapse text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th dir="auto" className="border border-border bg-muted/50 px-2.5 py-1.5 text-left font-medium">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td dir="auto" className="border border-border px-2.5 py-1.5">
      {children}
    </td>
  ),
  a: ({ children, href }) => {
    const safeHref = href ? safePublicMarkdownUrl(href) : "";
    if (!safeHref) {
      return <span>{children}</span>;
    }
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer nofollow ugc"
        className="text-primary underline underline-offset-4 transition-colors hover:text-primary/80"
      >
        {children}
      </a>
    );
  },
};

// Safe Markdown renderer for untrusted public text. Never renders raw HTML, images, external
// embeds, private mentions, or Kanvil ticket links.
export function PublicMarkdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn("min-w-0 [overflow-wrap:anywhere]", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        allowedElements={[...allowedPublicElements]}
        unwrapDisallowed
        urlTransform={safePublicMarkdownUrl}
        components={publicMarkdownComponents}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

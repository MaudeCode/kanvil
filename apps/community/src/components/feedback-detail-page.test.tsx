import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  exampleBoards,
  exampleFeedbackItems,
  type FeedbackItem,
} from "../../convex/exampleContent.ts";
import { assertNoUnsupportedMarkup } from "../../convex/policy.ts";
import { FeedbackDetailPage } from "./feedback-detail-page.tsx";

describe("community request detail discussion presentation", () => {
  it("renders safe Markdown and comment permalink anchors while excluding raw HTML, embeds, private mentions, and ticket resolution", () => {
    const board = exampleBoards[0]!;
    const baseItem = exampleFeedbackItems[0]!;
    const item: FeedbackItem = {
      ...baseItem,
      summary:
        "Use **keyboard sync** with `tabGroups` and [docs](https://example.com/guide). Mention [staff](mention:user-1) or KAN-141. ![embed](https://evil.test/pixel.png) <script>alert(1)</script>",
      comments: [
        {
          id: "c-vtg-2",
          authorName: "Claire Morales",
          authorRole: "team",
          body: "Confirmed for **nightly** via `syncLog` — see [notes](https://example.com/notes) and [bad](javascript:alert(1)).",
          createdAt: baseItem.createdAt + 3_600_000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <FeedbackDetailPage
        board={board}
        item={item}
        voted={false}
        onToggleVote={() => {}}
        onNavigate={() => {}}
      />,
    );

    // Safe Markdown renders structured emphasis, inline code, and safe external links.
    expect(html).toContain("<strong>keyboard sync</strong>");
    expect(html).toMatch(/<code[^>]*>tabGroups<\/code>/);
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain("<strong>nightly</strong>");
    expect(html).toMatch(/<code[^>]*>syncLog<\/code>/);
    expect(html).toContain('href="https://example.com/notes"');

    // Permalink anchor and hash link exist for direct reply navigation.
    expect(html).toContain('id="comment-c-vtg-2"');
    expect(html).toContain('href="/xenon/p/vertical-tab-groups-sync#comment-c-vtg-2"');

    // Private mentions, ticket links, external embeds, raw HTML, and unsafe schemes are never rendered.
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("mention:");
    expect(html).not.toContain("/tickets/KAN-141");
    expect(html).toContain("KAN-141");
  });

  it("rejects reference-style image embeds and private mention links server-side", () => {
    expect(() => assertNoUnsupportedMarkup("Look ![pixel][ref]", "body")).toThrow();
    expect(() => assertNoUnsupportedMarkup("Ping [staff](mention:user-1)", "body")).toThrow();
    expect(() =>
      assertNoUnsupportedMarkup(
        "Use **bold**, `code`, [docs](https://example.com/docs), and `KAN-141`.",
        "body",
      ),
    ).not.toThrow();
  });
});

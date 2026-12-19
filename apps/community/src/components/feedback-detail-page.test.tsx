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
      <FeedbackDetailPage board={board} item={item} onVote={() => {}} onNavigate={() => {}} />,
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

  it("renders bounded screenshot upload controls in the reply composer for signed-in participants", () => {
    const board = exampleBoards[0]!;
    const item = exampleFeedbackItems[0]!;
    const html = renderToStaticMarkup(
      <FeedbackDetailPage
        board={board}
        item={item}
        onVote={() => {}}
        onNavigate={() => {}}
        viewer={{
          authenticated: true,
          participant: {
            handle: "alice",
            displayName: "Alice",
          },
          email: "alice@example.test",
          emailLinkEnabled: true,
          linkedProviders: [],
          access: {
            isOwner: false,
            suspended: false,
            maintainerBoardIds: [],
            hasOwner: true,
            canClaimBootstrap: false,
          },
        }}
        discussion={{
          loading: false,
          comments: [],
          commentCount: 0,
          discussionsEnabled: true,
          discussionLocked: false,
          canComment: true,
          hasOlder: false,
          loadingOlder: false,
          onLoadOlder: async () => {},
          hasNewer: false,
          loadingNewer: false,
          onLoadNewer: async () => {},
          onJumpToLatest: () => {},
          onCreateComment: async () => {
            throw new Error("not used in static render");
          },
          onEditComment: async () => {
            throw new Error("not used in static render");
          },
          onWithdrawComment: async () => {},
        }}
      />,
    );

    expect(html).toContain('type="file"');
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
  });

  it("renders sanitized submission and comment screenshots via the visibility-checked attachment endpoint with accessible alt text", () => {
    const board = exampleBoards[0]!;
    const baseItem = exampleFeedbackItems[0]!;
    const item: FeedbackItem = {
      ...baseItem,
      attachments: [
        {
          id: "att-sub-1",
          filename: "panel.png",
          altText: "Collapsed pane at 390px width",
          contentType: "image/png",
          width: 390,
          height: 220,
          sizeBytes: 4200,
          url: "/api/community-attachments/att-sub-1",
          createdAt: baseItem.createdAt,
        },
      ],
      comments: [
        {
          id: "c-att-1",
          authorName: "Claire Morales",
          authorRole: "team",
          body: "Reproduced on nightly.",
          createdAt: baseItem.createdAt + 60_000,
          attachments: [
            {
              id: "att-cmt-1",
              filename: "trace.webp",
              altText: "Frame timing screenshot",
              contentType: "image/webp",
              width: 320,
              height: 180,
              sizeBytes: 3100,
              url: "/api/community-attachments/att-cmt-1",
              createdAt: baseItem.createdAt + 60_000,
            },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      <FeedbackDetailPage
        board={board}
        item={item}
        convexSiteUrl="https://community.convex.site"
        onVote={() => {}}
        onNavigate={() => {}}
      />,
    );

    expect(html).toContain(
      'src="https://community.convex.site/api/community-attachments/att-sub-1"',
    );
    expect(html).toContain('alt="Collapsed pane at 390px width"');
    expect(html).toContain(
      'src="https://community.convex.site/api/community-attachments/att-cmt-1"',
    );
    expect(html).toContain('alt="Frame timing screenshot"');
    expect(html).toContain('aria-label="Open screenshot Collapsed pane at 390px width"');
    expect(html).toContain('aria-label="Open screenshot Frame timing screenshot"');
  });
});

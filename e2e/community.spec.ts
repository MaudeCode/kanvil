import { type Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import {
  buildCommunityStatic,
  startCommunityFixture,
  type CommunityBuildArtifact,
} from "./community-fixture.ts";
import german from "../packages/contracts/src/i18n/de-DE/index.ts";

type Catalog = { readonly [key: string]: string | Catalog };
function text(catalog: Catalog, key: string): string {
  let node: string | Catalog | undefined = catalog;
  for (const part of key.split(".")) node = typeof node === "string" ? undefined : node?.[part];
  if (typeof node !== "string") throw new Error(`No catalog string ${key}`);
  return node;
}
const de = (key: string) => text(german, key);
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

let artifact: CommunityBuildArtifact;

test.beforeAll(() => {
  artifact = buildCommunityStatic();
});

test.afterAll(() => {
  artifact?.cleanup();
});

test("renders loading, ready, outage unavailable, and recovery states from the isolated Convex backend", async ({
  page,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, { holdInitialQuery: true });
  const privateRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
      privateRequests.push(pathname);
    }
  });

  try {
    // Initial query held in flight -> localized loading state.
    await page.goto(fixture.url);
    await expect(page.getByRole("status")).toContainText("Connecting to Community…");

    // Release backend query -> ready state with no sample users or seeded production board.
    fixture.release();
    await expect(
      page.getByRole("heading", { name: "Kanvil Community", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();
    await expect(page.getByText("No public boards yet", { exact: true })).toBeVisible();
    expect(privateRequests).toEqual([]);

    // Reactive Convex update with synthetic test-owned data.
    fixture.setPortalName("Synthetic Feedback Portal");
    await expect(
      page.getByRole("heading", { name: "Synthetic Feedback Portal", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Synthetic Feedback Portal — Kanvil Community");

    // Controlled backend outage -> localized unavailable state with retry action.
    fixture.setOutage(true);
    const alert = page.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Community is unavailable");
    await expect(alert).toContainText(
      "Could not reach the Community backend. Check your connection and retry.",
    );
    const retry = alert.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();

    // Recover backend and retry via keyboard.
    fixture.setOutage(false);
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Synthetic Feedback Portal", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();

    // Static build without public Convex runtime URL shows unconfigured unavailable state.
    await page.goto(fixture.unconfiguredUrl);
    await expect(page.getByRole("alert")).toContainText("Community is unavailable");
    await expect(page.getByRole("alert")).toContainText(
      "Set a public Convex URL to connect this portal.",
    );
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("localizes controls, supports keyboard navigation, and fits light, dark, phone, and foldable viewports", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir);

  try {
    await page.goto(fixture.url);
    await expect(
      page.getByRole("heading", { name: "Kanvil Community", level: 1, exact: true }),
    ).toBeVisible();

    // Skip link moves keyboard focus to main content.
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content", exact: true });
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main")).toBeFocused();

    // Switch appearance through keyboard interaction.
    const appearance = page.getByRole("button", { name: "Appearance", exact: true });
    await appearance.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitemradio", { name: "Dark", exact: true }).click();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);

    // Switch language to German and verify localized shell + reload persistence.
    await page.getByRole("button", { name: "Language", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Deutsch", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
    await expect(page.getByText(de("community.state.ready"), { exact: true })).toBeVisible();
    await expect(page.getByText(de("community.ready.noBoards"), { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await expect(page.getByText(de("community.ready.noBoards"), { exact: true })).toBeVisible();

    // Verify no horizontal overflow across light/dark, desktop, 390px, and foldable viewports.
    const viewports = [
      { name: "desktop", width: 1440, height: 900 },
      { name: "phone-390", width: 390, height: 844 },
      { name: "fold-cover", width: 360, height: 780 },
      { name: "fold-landscape", width: 594, height: 368 },
      { name: "fold-unfolded", width: 768, height: 1024 },
    ];
    for (const mode of ["light", "dark"] as const) {
      await page
        .getByRole("button", { name: de("community.shell.appearance"), exact: true })
        .click();
      await page
        .getByRole("menuitemradio", { name: de(`settings.theme.mode.${mode}`), exact: true })
        .click();
      for (const viewport of viewports) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await expect.poll(() => noHorizontalScroll(page)).toBe(true);
      }
    }
  } finally {
    await fixture.close();
  }
});

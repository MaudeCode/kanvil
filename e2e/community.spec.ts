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

test("renders multi-project directory, branded boards, individual discussion pages, URL filters, outage, and recovery", async ({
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
    await expect(page.getByRole("status")).toContainText("Loading…");

    // Release backend query -> multi-project directory, subtle footer credit, no Ready status badge.
    fixture.release();
    await expect(
      page.getByRole("heading", { name: "Projects", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("status")).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Xenon/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /Talaria/ })).toBeVisible();
    await expect(page.getByRole("contentinfo")).toContainText("Powered by Kanvil");
    expect(privateRequests).toEqual([]);

    // Entering a project board applies its own branding without Kanvil in the header.
    await page.getByRole("link", { name: /Xenon/ }).click();
    await expect(page).toHaveURL(/\/xenon$/);
    await expect(page.getByRole("banner")).toContainText("Xenon");
    await expect(page.getByRole("banner")).not.toContainText("Kanvil");
    await expect(page).toHaveTitle("Xenon");
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();

    // Live project rename updates the board header and document title.
    fixture.setBoardName("xenon", "Xenon Browser");
    await expect(page.getByRole("banner")).toContainText("Xenon Browser");
    await expect(page).toHaveTitle("Xenon Browser");

    // Clicking a feedback row navigates to its dedicated individual discussion page (not a sidebar sheet).
    await page.getByRole("link", { name: /Sync vertical tab groups across devices/ }).click();
    await expect(page).toHaveURL(/\/xenon\/p\/vertical-tab-groups-sync$/);
    await expect(page).toHaveTitle("Sync vertical tab groups across devices · Xenon Browser");
    await expect(
      page.getByRole("heading", {
        name: "Sync vertical tab groups across devices",
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Discussion", level: 2, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Team", { exact: true })).toBeVisible();

    // Browser back returns to the project feedback list.
    await page.goBack();
    await expect(page).toHaveURL(/\/xenon$/);
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();

    // Switching board views navigates to shareable /roadmap and /changelog paths.
    await page.getByRole("link", { name: "Roadmap", exact: true }).first().click();
    await expect(page).toHaveURL(/\/xenon\/roadmap$/);
    await expect(
      page.getByRole("heading", { name: "Roadmap", level: 1, exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Changelog", exact: true }).first().click();
    await expect(page).toHaveURL(/\/xenon\/changelog$/);
    await expect(
      page.getByRole("heading", { name: "Changelog", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("v1.4.0", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Feedback", exact: true }).first().click();

    // Filter popup updates URL and shows removable active-filter chips.
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Shipped", exact: true }).click();
    await expect(page).toHaveURL(/\/xenon\?status=shipped/);
    await expect(page.getByText("Reduce scroll latency on high-refresh displays")).toBeVisible();
    await expect(page.getByText("Sync vertical tab groups across devices")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Remove Status filter", exact: true }).click();
    await expect(page).not.toHaveURL(/status=shipped/);
    await expect(page.getByText("Sync vertical tab groups across devices")).toBeVisible();

    // Product switcher navigates cleanly to another hosted project board.
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    await page.getByRole("menuitem", { name: "Talaria", exact: true }).click();
    await expect(page).toHaveURL(/\/talaria$/);
    await expect(page.getByRole("banner")).toContainText("Talaria");
    await expect(page.getByText("Snap article and references across the fold hinge")).toBeVisible();

    // Controlled backend outage -> localized unavailable state with retry action.
    fixture.setOutage(true);
    const alert = page.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("This portal is unavailable");
    await expect(alert).toContainText(
      "Could not reach the backend. Check your connection and retry.",
    );
    const retry = alert.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();

    // Recover backend and retry via keyboard.
    fixture.setOutage(false);
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Snap article and references across the fold hinge")).toBeVisible();

    // Static build without public Convex runtime URL shows unconfigured unavailable state.
    await page.goto(fixture.unconfiguredUrl);
    await expect(page.getByRole("alert")).toContainText("This portal is unavailable");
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
    await page.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    await expect(
      page.getByRole("heading", {
        name: "Sync vertical tab groups across devices",
        level: 1,
        exact: true,
      }),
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

    // Switch language to German and verify localized shell + reload persistence on deep link.
    await page.getByRole("button", { name: "Language", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Deutsch", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
    await expect(page.getByRole("contentinfo")).toContainText(de("community.shell.poweredBy"));
    await expect(
      page.getByRole("heading", { name: de("community.detail.discussion"), level: 2, exact: true }),
    ).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await expect(page.getByRole("banner")).toContainText("Xenon");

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

test("supports community email-code registration, explicit OAuth linking with preserved filters, display name separation, sign-out cleanup, and foldable auth dialogs", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailCode: true },
  });
  const privateRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
      privateRequests.push(pathname);
    }
  });

  try {
    // Guests browse filtered boards freely; Sign in dialog offers ONLY configured methods (GitHub + Email code, no Google).
    await page.goto(`${fixture.url}xenon?status=shipped`);
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const signInDialog = page.getByRole("dialog");
    await expect(signInDialog.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
    await expect(signInDialog.getByRole("button", { name: "Continue with Google" })).toHaveCount(0);

    // Email code flow: invalid code shows localized error, valid code creates participant and signs in.
    await signInDialog.getByLabel("Email").fill("community-member@example.test");
    await signInDialog.getByRole("button", { name: "Send code" }).click();
    await expect(signInDialog.getByLabel("6-digit code")).toBeVisible();
    const sentCode = fixture.getEmailCodes().at(-1)?.code ?? "";
    expect(sentCode).toMatch(/^\d{6}$/);

    await signInDialog.getByLabel("6-digit code").fill("000000");
    await signInDialog.getByRole("button", { name: "Verify code" }).click();
    await expect(signInDialog.getByRole("alert")).toContainText("That code is invalid or expired.");

    await signInDialog.getByLabel("6-digit code").fill(sentCode);
    await signInDialog.getByRole("button", { name: "Verify code" }).click();
    await expect(signInDialog).toHaveCount(0);

    // Signed-in header shows Account control (not raw email); URL filter stays intact.
    await expect(page).toHaveURL(/\/xenon\?status=shipped$/);
    await expect(page.getByRole("banner")).not.toContainText("community-member@example.test");
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Account", exact: true }).click();

    const accountDialog = page.getByRole("dialog");
    await expect(accountDialog).toBeVisible();
    await expect(accountDialog).toContainText("community-member@example.test");
    await expect(accountDialog).toContainText("Enabled");

    // Reject email-shaped public display name, then save valid public display name.
    await accountDialog.getByLabel("Public display name").fill("community-member@example.test");
    await accountDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(accountDialog.getByRole("alert")).toContainText(
      "Enter a display name up to 60 characters without an email address.",
    );

    await accountDialog.getByLabel("Public display name").fill("Alex Rivera");
    await accountDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(accountDialog.getByRole("status")).toContainText("Saved");

    // Verify Account dialog fits the foldable landscape and narrow phone viewports cleanly.
    for (const viewport of [
      { width: 382, height: 580 },
      { width: 594, height: 368 },
      { width: 385, height: 571 },
    ]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => noHorizontalScroll(page)).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Authenticated explicit linking connects GitHub and preserves the filtered return path.
    fixture.setNextOAuthOutcome({
      accountId: "gh-alex-77",
      email: "alex-gh@example.test",
      name: "Alex GitHub",
    });
    await accountDialog.getByRole("button", { name: "Connect GitHub", exact: true }).click();
    await expect(page).toHaveURL(/\/xenon\?status=shipped$/);

    await page.getByRole("button", { name: "Account", exact: true }).click();
    await expect(page.getByRole("menu")).toContainText("Alex Rivera");
    await page.getByRole("menuitem", { name: "Account", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Connected");
    await page.keyboard.press("Escape");

    // Sign-out invalidates the session, clears private cached auth storage, and keeps guest browsing working.
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    const remainingAuthKeys = await page.evaluate(() =>
      Object.keys(window.localStorage).filter((key) => key.startsWith("kanvil-community-auth")),
    );
    expect(remainingAuthKeys).toEqual([]);

    // OAuth cancellation returns cleanly to the filtered URL with a localized error and no session.
    fixture.setNextOAuthOutcome({ error: "access_denied" });
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Continue with GitHub" }).click();
    await expect(page).toHaveURL(/\/xenon\?status=shipped$/);
    await expect(page.getByRole("alert")).toContainText("Sign-in was cancelled.");
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    expect(privateRequests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

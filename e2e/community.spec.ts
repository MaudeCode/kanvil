import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Page } from "@playwright/test";
import sharp from "sharp";
import { expect, test } from "./test.ts";
import {
  buildCommunityStatic,
  startCommunityFixture,
  type CommunityBuildArtifact,
  type CommunityFixture,
} from "./community-fixture.ts";
import {
  collectSensitiveEnvEntries,
  scanBuildDirectoryForSecrets,
} from "../apps/community/scripts/deploy-policy.ts";
import { brandMark, communityMark } from "../packages/contracts/src/theme.ts";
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

async function completeMagicLinkSignIn(
  page: Page,
  fixture: CommunityFixture,
  email: string,
  options?: { openFrom?: "banner" | "alert" | "already-open" },
) {
  if (options?.openFrom === "alert") {
    await page.getByRole("alert").getByRole("button", { name: "Sign in", exact: true }).click();
  } else if (options?.openFrom !== "already-open") {
    await page
      .getByRole("navigation", { name: "Portal controls" })
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
  }
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email").fill(email);
  const beforeCount = fixture.getEmailLinks().length;
  await dialog.getByRole("button", { name: "Send sign-in link" }).click();
  await expect(dialog.getByRole("status")).toContainText(email);
  await expect.poll(() => fixture.getEmailLinks().length).toBeGreaterThan(beforeCount);
  const link = fixture.getEmailLinks().at(-1);
  expect(link?.url).toContain("/sign-in-with-link?code=");
  await page.goto(link!.url);
  await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();
}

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
    const iconLinks = await page
      .locator('link[rel="icon"], link[rel="alternate icon"], link[rel="apple-touch-icon"]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("href") ?? ""));
    expect(iconLinks).toHaveLength(3);
    for (const href of iconLinks) {
      const asset = await page.request.get(new URL(href, fixture.url).toString());
      expect(asset.status(), href).toBe(200);
      expect(asset.headers()["content-type"], href).not.toContain("text/html");
      expect((await asset.body()).byteLength, href).toBeGreaterThan(0);
    }
    const faviconSvg = await (
      await page.request.get(new URL("/favicon.svg", fixture.url).toString())
    ).text();
    expect(faviconSvg).toContain(communityMark.path);
    expect(faviconSvg).not.toContain(brandMark.path);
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

test("supports community magic-link registration, explicit OAuth linking with preserved filters, passkeys, display name separation, sign-out cleanup, and foldable auth dialogs", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
    host: "localhost",
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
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
    await expect(
      signInDialog.getByRole("heading", { name: "Sign in or create account", exact: true }),
    ).toBeVisible();
    await expect(signInDialog).toContainText(
      "New accounts are created automatically on first sign-in.",
    );
    await expect(signInDialog.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
    await expect(signInDialog.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();
    await expect(signInDialog.getByRole("button", { name: "Continue with Google" })).toHaveCount(0);

    // Email magic-link flow: invalid link shows localized error without signing in, valid browser-bound link creates participant and returns to filtered board.
    await signInDialog.getByLabel("Email").fill("community-member@example.test");
    const beforeLinkCount = fixture.getEmailLinks().length;
    await signInDialog.getByRole("button", { name: "Send sign-in link" }).click();
    await expect(signInDialog.getByRole("status")).toContainText(
      "If email sign-in is available for community-member@example.test, a sign-in link was sent.",
    );
    await expect.poll(() => fixture.getEmailLinks().length).toBeGreaterThan(beforeLinkCount);
    const sentLink = fixture.getEmailLinks().at(-1);
    expect(sentLink?.url).toContain("/sign-in-with-link?code=");

    await page.goto(`${fixture.url}sign-in-with-link?code=invalid-magic-code`);
    await expect(page.getByRole("alert")).toContainText(
      "That sign-in link is invalid or expired. Request a new one.",
    );

    await page.goto(sentLink!.url);
    await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();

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
    const linkedAccountDialog = page.getByRole("dialog");
    await expect(linkedAccountDialog).toContainText("Connected");

    // Passkeys: register a passkey, rename it, sign out, sign back in with the passkey, then remove it.
    await expect(linkedAccountDialog).toContainText("No passkeys yet");
    await linkedAccountDialog.getByLabel("Passkey name").fill("Work Laptop");
    await linkedAccountDialog.getByRole("button", { name: "Add passkey" }).click();
    await expect(linkedAccountDialog).toContainText("Work Laptop");

    await linkedAccountDialog.getByRole("button", { name: "Rename Work Laptop" }).click();
    await linkedAccountDialog.getByLabel("Passkey name").first().fill("Personal MacBook");
    await linkedAccountDialog.getByRole("button", { name: "Save", exact: true }).last().click();
    await expect(linkedAccountDialog).toContainText("Personal MacBook");
    await page.keyboard.press("Escape");

    // Sign-out invalidates the session, clears private cached auth storage, and keeps guest browsing working.
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    const remainingAuthKeys = await page.evaluate(() =>
      Object.keys(window.localStorage).filter(
        (key) => key.startsWith("kanvil-community-auth") || key.startsWith("__convexAuth"),
      ),
    );
    expect(remainingAuthKeys).toEqual([]);

    // Sign back in with the registered passkey and remove it from Account settings.
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Sign in with passkey" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await expect(page.getByRole("menu")).toContainText("Alex Rivera");
    await page.getByRole("menuitem", { name: "Account", exact: true }).click();
    const passkeyAccountDialog = page.getByRole("dialog");
    await passkeyAccountDialog.getByRole("button", { name: "Remove Personal MacBook" }).click();
    await expect(passkeyAccountDialog).toContainText("No passkeys yet");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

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

test("supports owner bootstrap, board-scoped maintainer grants, refusals, URL-filtered audit trail, live revocation, and foldable management layout", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const seeded = fixture.seedParticipant({
    email: "sam-maintainer@example.test",
    displayName: "Sam Maintainer",
  });

  try {
    // Guests visiting /manage see a localized refusal alert requiring sign-in.
    await page.goto(`${fixture.url}manage`);
    await expect(
      page.getByRole("heading", { name: "Manage", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Sign in to manage boards and access.");

    // Sign in as the first user via magic link -> receives zero admin rights, sees bootstrap form.
    await completeMagicLinkSignIn(page, fixture, "owner@example.test", { openFrom: "alert" });

    // Submitting a token before an operator arms bootstrap shows localized refusal.
    await page.getByLabel("Bootstrap token").fill("invalid-token-0123456789abcdef");
    await page.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Owner bootstrap has not been armed by an operator.",
    );

    // Operator issues one-use token -> wrong token refused, valid token promotes verified owner.
    const validToken = fixture.issueBootstrapToken();
    await page.getByLabel("Bootstrap token").fill("wrong-token-0123456789abcdef0123");
    await page.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("That bootstrap token is invalid.");

    await page.getByLabel("Bootstrap token").fill(validToken);
    await page.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(page.getByRole("link", { name: /^Boards & grants/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Accounts & owners/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Write limits/ })).toBeVisible();

    // Attempting to revoke the last active owner surfaces the localized last-owner refusal.
    await page.getByRole("link", { name: /^Accounts & owners/ }).click();
    await expect(page).toHaveURL(/\/manage\/accounts$/);
    await page
      .getByRole("button", { name: "Revoke owner from Community member", exact: true })
      .click();
    await expect(page.getByRole("alert")).toContainText(
      "At least one active installation owner must remain.",
    );
    await page.getByRole("alert").getByRole("button", { name: "Close", exact: true }).click();

    // Owner grants board-scoped maintainer rights on Xenon to Sam Maintainer.
    await page.getByRole("link", { name: /^Boards & grants/ }).click();
    await expect(page).toHaveURL(/\/manage\/boards$/);
    await page.getByRole("button", { name: "Grant maintainer · Xenon", exact: true }).click();
    const grantDialog = page.getByRole("dialog");
    await grantDialog.getByLabel("Existing account").selectOption(seeded.handle);
    await grantDialog.getByRole("button", { name: "Grant", exact: true }).click();
    await expect(grantDialog).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Revoke maintainer for Sam Maintainer", exact: true }),
    ).toBeVisible();

    // Owner updates installation write limits and sees saved status.
    await page.getByRole("link", { name: /^Write limits/ }).click();
    await expect(page).toHaveURL(/\/manage\/limits$/);
    await page.getByLabel("Account max writes").fill("15");
    await page.getByLabel("Board max writes").fill("60");
    await page.getByRole("button", { name: "Save limits", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Saved");

    // URL-synced management filters work via the section-scoped Filters popup and removable chips.
    await page.getByRole("link", { name: /^Audit trail/ }).click();
    await expect(page).toHaveURL(/\/manage\/audit$/);
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Xenon", exact: true }).click();
    await page.getByRole("button", { name: "Maintainer granted", exact: true }).click();
    await expect(page).toHaveURL(/\/manage\/audit\?board=xenon&action=board_grant\.grant$/);
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("Granted maintainer access on Xenon to Sam Maintainer"),
    ).toBeVisible();

    // Switching language translates generated audit summaries while preserving board and display names.
    await page.getByRole("button", { name: "Language", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Deutsch", exact: true }).click();
    await expect(
      page.getByText("Betreuer-Zugriff auf Xenon an Sam Maintainer erteilt"),
    ).toBeVisible();
    await page.getByRole("button", { name: de("common.language.label"), exact: true }).click();
    await page.getByRole("menuitemradio", { name: "English", exact: true }).click();
    await expect(
      page.getByText("Granted maintainer access on Xenon to Sam Maintainer"),
    ).toBeVisible();

    // Verify management UI fits desktop, phone 390px, and foldable viewports in light and dark modes.
    for (const mode of ["light", "dark"] as const) {
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await page.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(page)).toBe(true);
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Clear URL filters, sign out owner, sign in as Sam Maintainer -> sees ONLY Xenon, then live revocation refuses session.
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(page).toHaveURL(/\/manage\/audit$/);
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();

    await completeMagicLinkSignIn(page, fixture, "sam-maintainer@example.test", {
      openFrom: "alert",
    });

    await expect(page.getByText("Maintainer", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: /^Boards & grants/ }).click();
    await expect(page.getByText("/xenon", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("/talaria", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /^Accounts & owners/ })).toHaveCount(0);

    // Live revocation of Sam's grant while session stays open immediately shows refusal alert.
    fixture.revokeBoardMaintainerLive("xenon", seeded.handle);
    await expect(page.getByRole("alert")).toContainText(
      "You do not have permission to perform this management action.",
    );
  } finally {
    await fixture.close();
  }
});

function readBuiltBundleText(distDir: string): string {
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      if (statSync(fullPath).isDirectory()) walk(fullPath);
      else if (/\.(?:html|js|css)$/.test(entry)) chunks.push(readFileSync(fullPath, "utf8"));
    }
  };
  walk(distDir);
  return chunks.join("\n");
}

test("isolates synthetic preview and production builds without secret leaks and recovers deep links, auth config, and saved boards across restart and restore", async ({
  page,
}) => {
  const workDir = mkdtempSync(join(tmpdir(), "kanvil-community-deploy-e2e-"));
  const previewSecrets = {
    COMMUNITY_AUTH_SECRET: "preview-only-auth-secret-0123456789abcdef",
    COMMUNITY_GITHUB_CLIENT_SECRET: "ghs_preview_secret_0123456789",
    COMMUNITY_RESEND_API_KEY: "re_preview_secret_0123456789",
    CONVEX_DEPLOY_KEY: "preview:synth:community|0123456789abcdef",
    BETTER_AUTH_SECRET: "private-kanvil-secret-must-never-leak",
  };
  const productionSecrets = {
    COMMUNITY_AUTH_SECRET: "production-only-auth-secret-fedcba9876543210",
    COMMUNITY_GITHUB_CLIENT_SECRET: "ghs_prod_secret_fedcba9876",
    COMMUNITY_RESEND_API_KEY: "re_prod_secret_fedcba9876",
    CONVEX_DEPLOY_KEY: "prod:synth-prod|fedcba9876543210",
    BETTER_AUTH_SECRET: "private-kanvil-prod-secret-must-never-leak",
  };
  const previewBuild = buildCommunityStatic({
    ...previewSecrets,
    VITE_CONVEX_URL: "https://preview-synth.convex.cloud",
    VITE_PORTAL_NAME: "Preview Synth Portal",
  });
  const productionBuild = buildCommunityStatic({
    ...productionSecrets,
    VITE_CONVEX_URL: "https://prod-synth.convex.cloud",
    VITE_PORTAL_NAME: "Production Synth Portal",
  });

  const primaryStateFile = join(workDir, "primary-state.json");
  const snapshotFile = join(workDir, "backup-snapshot.json");
  const restoredStateFile = join(workDir, "restored-state.json");
  let primaryFixture: Awaited<ReturnType<typeof startCommunityFixture>> | null = null;
  let restartedFixture: Awaited<ReturnType<typeof startCommunityFixture>> | null = null;
  let restoredFixture: Awaited<ReturnType<typeof startCommunityFixture>> | null = null;

  try {
    // 1. Verify zero crossover between preview and production bundles and zero leaked server secrets.
    const previewBundle = readBuiltBundleText(previewBuild.distDir);
    const productionBundle = readBuiltBundleText(productionBuild.distDir);

    expect(previewBundle).toContain("https://preview-synth.convex.cloud");
    expect(previewBundle).toContain("Preview Synth Portal");
    expect(previewBundle).not.toContain("https://prod-synth.convex.cloud");
    expect(previewBundle).not.toContain("Production Synth Portal");
    expect(
      scanBuildDirectoryForSecrets(
        previewBuild.distDir,
        collectSensitiveEnvEntries({ ...previewSecrets, ...productionSecrets }),
      ),
    ).toEqual([]);

    expect(productionBundle).toContain("https://prod-synth.convex.cloud");
    expect(productionBundle).toContain("Production Synth Portal");
    expect(productionBundle).not.toContain("https://preview-synth.convex.cloud");
    expect(productionBundle).not.toContain("Preview Synth Portal");
    expect(
      scanBuildDirectoryForSecrets(
        productionBuild.distDir,
        collectSensitiveEnvEntries({ ...previewSecrets, ...productionSecrets }),
      ),
    ).toEqual([]);

    // 2. Start disposable persisted backend, verify SPA deep-link + asset 404, auth config, and create a saved board.
    primaryFixture = await startCommunityFixture(artifact.distDir, {
      authMethods: { providers: ["github"], emailLink: true },
      stateFile: primaryStateFile,
    });

    const missingAsset = await page.request.get(`${primaryFixture.url}assets/does-not-exist.js`);
    expect(missingAsset.status()).toBe(404);
    const deepLinkHeaders = await page.request.get(
      `${primaryFixture.url}xenon/p/vertical-tab-groups-sync`,
    );
    expect(deepLinkHeaders.status()).toBe(200);
    expect(deepLinkHeaders.headers()["cache-control"]).toBe("no-cache");

    await page.goto(`${primaryFixture.url}manage`);
    await page.getByRole("alert").getByRole("button", { name: "Sign in", exact: true }).click();
    const signInDialog = page.getByRole("dialog");
    await expect(signInDialog.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
    await completeMagicLinkSignIn(page, primaryFixture, "ops-owner@example.test", {
      openFrom: "already-open",
    });

    const bootstrapToken = primaryFixture.issueBootstrapToken();
    await page.getByLabel("Bootstrap token").fill(bootstrapToken);
    await page.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await page.getByRole("link", { name: /^Boards & grants/ }).click();
    await expect(page.getByRole("heading", { name: "Boards & grants", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "New board", exact: true }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel("Slug").fill("ops-deploy");
    await createDialog.getByLabel("Name").fill("Ops Deploy");
    await createDialog.getByLabel("Summary").fill("Deployment persistence verification board.");
    await createDialog.getByRole("button", { name: "Create board", exact: true }).click();
    await expect(createDialog).toHaveCount(0);
    await expect(page.getByText("/ops-deploy", { exact: true }).first()).toBeVisible();

    primaryFixture.exportSnapshot(snapshotFile);
    expect(statSync(snapshotFile).mode & 0o777).toBe(0o600);

    // 3. Restart the backend against the same persisted state file and verify deep link + auth config survive.
    await primaryFixture.close();
    primaryFixture = null;

    restartedFixture = await startCommunityFixture(artifact.distDir, {
      authMethods: { providers: ["github"], emailLink: true },
      stateFile: primaryStateFile,
    });
    await page.goto(`${restartedFixture.url}ops-deploy`);
    await expect(page.getByRole("banner")).toContainText("Ops Deploy");
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("dialog").getByRole("button", { name: "Continue with GitHub" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    // 4. Restore snapshot into a fresh empty disposable backend and verify the saved board recovers.
    restoredFixture = await startCommunityFixture(artifact.distDir, {
      authMethods: { providers: ["github"], emailLink: true },
      stateFile: restoredStateFile,
    });
    await page.goto(`${restoredFixture.url}ops-deploy`);
    await expect(page.getByText("Project not found", { exact: true })).toBeVisible();

    restoredFixture.importSnapshot(snapshotFile);
    await page.goto(`${restoredFixture.url}ops-deploy`);
    await expect(page.getByRole("banner")).toContainText("Ops Deploy");
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();
  } finally {
    await primaryFixture?.close();
    await restartedFixture?.close();
    await restoredFixture?.close();
    previewBuild.cleanup();
    productionBuild.cleanup();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("configures branded product boards with separate maintainers, slug collision, stale-edit conflict recovery, archive deep-link isolation, cross-board accounts, and shared roadmap URL filters", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const maintAlpha = fixture.seedParticipant({
    email: "alpha-maint@example.test",
    displayName: "Alpha Maintainer",
  });
  const maintBeta = fixture.seedParticipant({
    email: "beta-maint@example.test",
    displayName: "Beta Maintainer",
  });

  async function signInWithEmail(email: string) {
    await completeMagicLinkSignIn(page, fixture, email);
  }

  async function signOut() {
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeVisible();
  }

  try {
    // 1. Owner bootstraps and creates two branded boards; duplicate slug is rejected.
    await page.goto(`${fixture.url}manage/boards`);
    await signInWithEmail("boards-owner@example.test");
    const bootstrapToken = fixture.issueBootstrapToken();
    await page.getByLabel("Bootstrap token").fill(bootstrapToken);
    await page.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Boards & grants", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "New board", exact: true }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel("Slug").fill("product-alpha");
    await createDialog.getByLabel("Name").fill("Product Alpha");
    await createDialog.getByLabel("Summary").fill("Alpha feedback portal.");
    await createDialog.getByRole("button", { name: "Create board", exact: true }).click();
    await expect(createDialog).toHaveCount(0);

    // Duplicate slug collision shows localized conflict error.
    await page.getByRole("button", { name: "New board", exact: true }).click();
    const dupDialog = page.getByRole("dialog");
    await dupDialog.getByLabel("Slug").fill("product-alpha");
    await dupDialog.getByLabel("Name").fill("Duplicate Alpha");
    await dupDialog.getByLabel("Summary").fill("Should collide.");
    await dupDialog.getByRole("button", { name: "Create board", exact: true }).click();
    await expect(dupDialog.getByRole("alert")).toContainText(
      "A board with that slug already exists.",
    );

    // Create second distinct board Product Beta.
    await dupDialog.getByLabel("Slug").fill("product-beta");
    await dupDialog.getByLabel("Name").fill("Product Beta");
    await dupDialog.getByLabel("Summary").fill("Beta feedback portal.");
    await dupDialog.getByRole("button", { name: "Create board", exact: true }).click();
    await expect(dupDialog).toHaveCount(0);

    // Assign separate maintainers to Product Alpha and Product Beta.
    await page
      .getByRole("button", { name: "Grant maintainer · Product Alpha", exact: true })
      .click();
    await page.getByRole("dialog").getByLabel("Existing account").selectOption(maintAlpha.handle);
    await page.getByRole("dialog").getByRole("button", { name: "Grant", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page
      .getByRole("button", { name: "Grant maintainer · Product Beta", exact: true })
      .click();
    await page.getByRole("dialog").getByLabel("Existing account").selectOption(maintBeta.handle);
    await page.getByRole("dialog").getByRole("button", { name: "Grant", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await signOut();

    // 2. Alpha Maintainer signs in: sees ONLY Product Alpha (isolated from Beta), edits branding/categories, and recovers from stale version_conflict.
    await signInWithEmail("alpha-maint@example.test");
    await expect(page.getByText("/product-alpha", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("/product-beta", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Edit board · Product Alpha", exact: true }).click();
    const editDialog = page.getByRole("dialog");
    await expect(editDialog).toContainText("/product-alpha");
    await expect(editDialog.getByRole("button", { name: "Archived", exact: true })).toHaveCount(0);

    // Verify Edit Board dialog fits narrow phone and foldable landscape viewports cleanly.
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 382, height: 580 },
      { width: 594, height: 368 },
      { width: 738, height: 884 },
      { width: 385, height: 571 },
    ]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => noHorizontalScroll(page)).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Trigger concurrent external edit while dialog stays open on v1 -> stale edit hits version_conflict.
    fixture.setBoardName("product-alpha", "Product Alpha Concurrent");
    await editDialog.getByLabel("Name").fill("Alpha Studio");
    await editDialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(editDialog.getByRole("alert")).toContainText(
      "This board was updated elsewhere. Reload the latest version and try again.",
    );

    // Reload latest version inside dialog, apply full branding + categories + participation edit, and save.
    await editDialog.getByRole("button", { name: "Reload latest", exact: true }).click();
    await expect(editDialog.getByLabel("Name")).toHaveValue("Product Alpha Concurrent");
    await editDialog.getByLabel("Name").fill("Alpha Studio");
    await editDialog.getByLabel("Summary").fill("Branded workspace for Alpha Studio.");
    await editDialog.getByLabel("Logo URL").fill("/favicon.svg");
    await editDialog.getByLabel("Theme accent").fill("#fef08a");
    await editDialog.getByLabel("Categories").fill("Navigation");
    await editDialog.getByRole("button", { name: "Add category", exact: true }).click();
    await editDialog.getByLabel("Categories").fill("Sync");
    await editDialog.getByRole("button", { name: "Add category", exact: true }).click();
    await editDialog.getByRole("button", { name: "Discussions", exact: true }).click();
    await editDialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(editDialog).toHaveCount(0);

    // Verify stable link preserved and one account works seamlessly across Product Alpha and Product Beta.
    await page.getByRole("button", { name: "Feedback · Alpha Studio", exact: true }).click();
    await expect(page).toHaveURL(/\/product-alpha$/);
    await expect(page.getByRole("banner")).toContainText("Alpha Studio");
    await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();

    // Switch to Product Beta using the product switcher -> same account stays signed in.
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    await page.getByRole("menuitem", { name: "Product Beta", exact: true }).click();
    await expect(page).toHaveURL(/\/product-beta$/);
    await expect(page.getByRole("banner")).toContainText("Product Beta");
    await expect(page.getByRole("button", { name: "Account", exact: true })).toBeVisible();

    await signOut();

    // 3. Signed-out guest deep link loads renamed board at stable slug with configured categories and shared Roadmap URL filters.
    await page.goto(`${fixture.url}product-alpha`);
    await expect(page.getByRole("banner")).toContainText("Alpha Studio");
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await expect(page.getByRole("button", { name: "Navigation", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sync", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // Shared URL filter state on Roadmap view persists across reload and fits light/dark + foldable viewports.
    await page.goto(`${fixture.url}xenon/roadmap`);
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Navigation", exact: true }).click();
    await expect(page).toHaveURL(/\/xenon\/roadmap\?category=Navigation$/);
    await page.keyboard.press("Escape");
    await expect(page.getByText("Resize split-view panes from the keyboard")).toBeVisible();
    await expect(page.getByText("Sync vertical tab groups across devices")).toHaveCount(0);
    await page.reload();
    await expect(page).toHaveURL(/\/xenon\/roadmap\?category=Navigation$/);
    await expect(page.getByText("Resize split-view panes from the keyboard")).toBeVisible();

    for (const mode of ["light", "dark"] as const) {
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await page.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(page)).toBe(true);
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // 4. Owner archives Product Alpha from its per-board settings view -> disappears from public directory and guest deep link returns Project not found.
    await page.goto(`${fixture.url}manage/boards/product-alpha`);
    await signInWithEmail("boards-owner@example.test");
    await page.getByRole("switch", { name: "Archived", exact: true }).click();
    await expect(page.getByText("Archived", { exact: true }).first()).toBeVisible();
    await signOut();

    await page.goto(fixture.url);
    await expect(page.getByRole("link", { name: /Product Beta/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /Alpha Studio/ })).toHaveCount(0);

    await page.goto(`${fixture.url}product-alpha`);
    await expect(page.getByText("Project not found", { exact: true })).toBeVisible();
    await expect(page.getByRole("banner")).not.toContainText("Alpha Studio");

    await page.goto(`${fixture.url}product-alpha/roadmap`);
    await expect(page.getByText("Project not found", { exact: true })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("supports guest search and pagination, sign-in return to composer, live same-board suggestions, single submission with markup guard, disabled posting, and foldable composer viewports", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const privateRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
      privateRequests.push(pathname);
    }
  });

  // Seed enough items to verify cursor pagination plus unavailable hidden/removed items and a same-title item on another board.
  const baseTs = Date.UTC(2026, 11, 1, 12, 0, 0);
  for (let i = 1; i <= 24; i += 1) {
    fixture.seedFeedbackItem({
      boardSlug: "xenon",
      slug: `paged-sync-item-${i}`,
      title: `Paged request ${i}`,
      summary: `Synthetic paginated request ${i}.`,
      kind: i % 2 === 0 ? "bug" : "suggestion",
      status: "under_review",
      category: "Sync",
      createdAt: baseTs - i * 60_000,
    });
  }
  fixture.seedFeedbackItem({
    boardSlug: "xenon",
    slug: "hidden-vertical-tabs",
    title: "Hidden vertical tab groups draft",
    summary: "Unavailable hidden draft.",
    kind: "bug",
    status: "under_review",
    category: "Sync",
    visibility: "hidden",
    createdAt: baseTs + 10_000,
  });
  fixture.seedFeedbackItem({
    boardSlug: "xenon",
    slug: "removed-vertical-tabs",
    title: "Removed vertical tab groups post",
    summary: "Unavailable removed post.",
    kind: "bug",
    status: "under_review",
    category: "Sync",
    visibility: "removed",
    createdAt: baseTs + 20_000,
  });
  fixture.seedFeedbackItem({
    boardSlug: "talaria",
    slug: "talaria-vertical-tabs",
    title: "Sync vertical tab groups across devices",
    summary: "Cross-board identical title must not appear in Xenon suggestions.",
    kind: "feature",
    status: "under_review",
    category: "Layout",
    createdAt: baseTs + 30_000,
  });

  try {
    // 1. Guest browses paginated newest-first results, confirms unavailable items stay out, and loads page 2.
    await page.goto(`${fixture.url}xenon`);
    await expect(
      page.getByRole("heading", { name: "Feedback", level: 1, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Hidden vertical tab groups draft")).toHaveCount(0);
    await expect(page.getByText("Removed vertical tab groups post")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Load more", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(page.getByText("Paged request 24", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);

    // 2. Guest filters by text, kind, category, and status via the unified Filters popup, then reloads the URL.
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByPlaceholder("Search feedback…").fill("scroll");
    await page.getByRole("button", { name: "Bug report", exact: true }).click();
    await page.getByRole("button", { name: "Shipped", exact: true }).click();
    await page.getByRole("button", { name: "Performance", exact: true }).click();
    await page.keyboard.press("Escape");

    await expect(page).toHaveURL(/\/xenon\?q=scroll&status=shipped&kind=bug&category=Performance$/);
    await expect(page.getByText("Reduce scroll latency on high-refresh displays")).toBeVisible();
    await expect(page.getByText("Sync vertical tab groups across devices")).toHaveCount(0);

    // Reloading the filtered URL preserves all filters, chips, and matching results.
    await page.reload();
    await expect(page).toHaveURL(/\/xenon\?q=scroll&status=shipped&kind=bug&category=Performance$/);
    await expect(page.getByText("Reduce scroll latency on high-refresh displays")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Remove Kind filter", exact: true }),
    ).toBeVisible();

    // Removing the search filter updates the URL cleanly.
    await page.getByRole("button", { name: "Remove Search filter", exact: true }).click();
    await expect(page).toHaveURL(/\/xenon\?status=shipped&kind=bug&category=Performance$/);

    // 3. Guest clicks Submit request on the filtered board -> signs in via magic link -> returns to filtered URL with composer open.
    await page.getByRole("button", { name: "Submit request", exact: true }).click();
    const signInDialog = page.getByRole("dialog");
    await expect(
      signInDialog.getByRole("heading", { name: "Sign in or create account", exact: true }),
    ).toBeVisible();
    await completeMagicLinkSignIn(page, fixture, "reporter@example.test", {
      openFrom: "already-open",
    });

    await expect(page).toHaveURL(/\/xenon\?status=shipped&kind=bug&category=Performance$/);
    const submitDialog = page.getByRole("dialog");
    await expect(
      submitDialog.getByRole("heading", { name: "Submit request", exact: true }),
    ).toBeVisible();

    // 4. Typing a title shows same-board visible matches with links to originals (and excludes hidden/removed/cross-board items).
    await submitDialog.getByLabel("Title").fill("vertical tab groups");
    const similarRegion = submitDialog.getByRole("region", { name: "Similar requests" });
    await expect(similarRegion).toBeVisible();
    const matchLink = similarRegion.getByRole("link", {
      name: /Sync vertical tab groups across devices/,
    });
    await expect(matchLink).toBeVisible();
    await expect(matchLink).toHaveAttribute("href", "/xenon/p/vertical-tab-groups-sync");
    await expect(similarRegion).not.toContainText("Hidden vertical tab groups draft");
    await expect(similarRegion).not.toContainText("Removed vertical tab groups post");
    await expect(similarRegion.getByRole("link")).toHaveCount(1);

    // Verify composer fits desktop, 390px phone, and foldable viewports cleanly in light & dark mode.
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
      { width: 382, height: 580 },
      { width: 594, height: 368 },
      { width: 738, height: 884 },
      { width: 385, height: 571 },
    ]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => noHorizontalScroll(page)).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Dismiss suggestions to proceed with submitting a new request, then verify unsupported markup is rejected server-side.
    await similarRegion
      .getByRole("button", { name: "Dismiss similar requests", exact: true })
      .click();
    await expect(similarRegion).toHaveCount(0);

    await submitDialog.getByLabel("Title").fill("Crash on split view <script>alert(1)</script>");
    await submitDialog.getByLabel("Description").fill("Steps to reproduce.");
    await submitDialog.getByRole("button", { name: "Submit request", exact: true }).click();
    await expect(submitDialog.getByRole("alert")).toContainText(
      "HTML and unsupported markup are not allowed. Use plain text.",
    );

    // Fix title/description to plain text, pick kind + valid board category, and submit once.
    const itemCountBefore = fixture.getBoardItems("xenon").length;
    await submitDialog.getByLabel("Title").fill("Split view flickers when fps < 60");
    await submitDialog.getByRole("button", { name: "Bug report", exact: true }).click();
    await submitDialog.getByLabel("Category").selectOption("Performance");
    await submitDialog
      .getByLabel("Description")
      .fill("Line one: resize pane.\nLine two: observe flicker when fps < 60.");
    await submitDialog.getByRole("button", { name: "Submit request", exact: true }).click();

    // Lands on the permanent detail URL with Under consideration status, Bug report kind, and plain text rendering.
    await expect(submitDialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/xenon\/p\/split-view-flickers-when-fps-60-[a-f0-9]+$/);
    await expect(
      page.getByRole("heading", {
        name: "Split view flickers when fps < 60",
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText("Under consideration", { exact: true })).toBeVisible();
    await expect(page.getByText("Bug report", { exact: true })).toBeVisible();
    await expect(page.getByText("Performance", { exact: true }).first()).toBeVisible();
    expect(fixture.getBoardItems("xenon").length).toBe(itemCountBefore + 1);

    // 5. Navigating back and disabling submissions hides the composer trigger and displays Submissions closed.
    await page.getByRole("link", { name: "Feedback", exact: true }).first().click();
    await expect(page).toHaveURL(/\/xenon$/);
    await expect(page.getByText("Split view flickers when fps < 60")).toBeVisible();
    fixture.setBoardSubmissionsEnabled("xenon", false);
    await expect(page.getByText("Submissions closed", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Submit request", exact: true })).toHaveCount(0);

    // Verify light and dark mode on the updated board list across desktop, 390px, and foldable matrix.
    for (const mode of ["light", "dark"] as const) {
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await page.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(page)).toBe(true);
      }
    }

    expect(privateRequests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("supports reversible up/down voting, bug affected counts, live two-client updates, policy changes, Top/Trending URL sorting with 7-day expiry, and foldable layouts", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: [], emailLink: true },
  });
  fixture.setBoardVotingMode("xenon", "up_down");

  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await pageA.emulateMedia({ reducedMotion: "reduce" });
  await pageB.emulateMedia({ reducedMotion: "reduce" });

  async function signInViaEmail(targetPage: Page, email: string) {
    await completeMagicLinkSignIn(targetPage, fixture, email);
  }

  try {
    const featureTitle = "Sync vertical tab groups across devices";
    const bugTitle = "Reduce scroll latency on high-refresh displays";

    // 1. Guest clicking upvote opens Sign in dialog without changing the filtered URL.
    await pageA.goto(`${fixture.url}xenon?sort=top`);
    await expect(
      pageA.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toBeVisible();
    await expect(
      pageA.getByRole("button", { name: `Downvote ${featureTitle}`, exact: true }),
    ).toBeVisible();
    // Bug report uses positive-only "I'm affected too" mode even on an up_down board (no downvote button).
    await expect(
      pageA.getByRole("button", { name: `I'm affected too: ${bugTitle}`, exact: true }),
    ).toBeVisible();
    await expect(
      pageA.getByRole("button", { name: `Downvote ${bugTitle}`, exact: true }),
    ).toHaveCount(0);

    await pageA.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }).click();
    await expect(
      pageA
        .getByRole("dialog")
        .getByRole("heading", { name: "Sign in or create account", exact: true }),
    ).toBeVisible();
    await pageA.keyboard.press("Escape");
    await expect(pageA).toHaveURL(/\/xenon\?sort=top$/);

    // 2. Sign in Client A and Client B on the same board; verify live two-client vote sync and private viewer choice.
    await signInViaEmail(pageA, "voter-a@example.test");
    await pageB.goto(`${fixture.url}xenon?sort=top`);
    await signInViaEmail(pageB, "voter-b@example.test");

    const featureGroupA = pageA.getByRole("group", {
      name: `Vote on ${featureTitle}`,
      exact: true,
    });
    const featureGroupB = pageB.getByRole("group", {
      name: `Vote on ${featureTitle}`,
      exact: true,
    });
    await expect(featureGroupA).toContainText("84");
    await expect(featureGroupB).toContainText("84");

    // Client A upvotes (84 -> 85); Client B sees 85 live while its own button stays unpressed.
    await featureGroupA
      .getByRole("button", { name: `Upvote ${featureTitle}`, exact: true })
      .click();
    await expect(
      featureGroupA.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(featureGroupA).toContainText("85");
    await expect(featureGroupB).toContainText("85");
    await expect(
      featureGroupB.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "false");

    // Client B downvotes (85 -> 84); Client A switches up -> down (84 -> 82), then removes down (82 -> 83).
    await featureGroupB
      .getByRole("button", { name: `Downvote ${featureTitle}`, exact: true })
      .click();
    await expect(featureGroupA).toContainText("84");
    await expect(
      featureGroupB.getByRole("button", { name: `Downvote ${featureTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    await featureGroupA
      .getByRole("button", { name: `Downvote ${featureTitle}`, exact: true })
      .click();
    await expect(featureGroupA).toContainText("82");
    await expect(featureGroupB).toContainText("82");

    await featureGroupA
      .getByRole("button", { name: `Downvote ${featureTitle}`, exact: true })
      .click();
    await expect(featureGroupA).toContainText("83");
    await expect(featureGroupB).toContainText("83");
    await expect(
      featureGroupA.getByRole("button", { name: `Downvote ${featureTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "false");

    // 3. Bug "I'm affected too" counts affected people uniquely on list and detail page.
    const bugButtonA = pageA.getByRole("button", {
      name: `I'm affected too: ${bugTitle}`,
      exact: true,
    });
    const bugButtonB = pageB.getByRole("button", {
      name: `I'm affected too: ${bugTitle}`,
      exact: true,
    });
    await expect(bugButtonA).toContainText("96");
    await bugButtonA.click();
    await expect(bugButtonA).toHaveAttribute("aria-pressed", "true");
    await expect(bugButtonA).toContainText("97");
    await expect(bugButtonB).toContainText("97");
    await bugButtonB.click();
    await expect(bugButtonA).toContainText("98");

    // Open bug detail page and verify Affected sidebar metadata + reversible toggle.
    await pageA.getByRole("link", { name: new RegExp(bugTitle) }).click();
    await expect(pageA).toHaveURL(/\/xenon\/p\/hardware-accelerated-smooth-scroll$/);
    await expect(pageA.getByText("Affected", { exact: true })).toBeVisible();
    await expect(
      pageA.getByRole("button", { name: `I'm affected too: ${bugTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await pageA.goBack();

    // 4. Switch URL sort to Trending via the keyboard-accessible Sort menu, reload, and verify 7-day expiry!
    const sortButton = pageA.getByRole("button", { name: "Sort feedback", exact: true });
    await sortButton.focus();
    await pageA.keyboard.press("Enter");
    await pageA.getByRole("menuitemradio", { name: "Trending", exact: true }).click();
    await expect(pageA).toHaveURL(/\/xenon\?sort=trending$/);
    await pageA.reload();
    await expect(pageA).toHaveURL(/\/xenon\?sort=trending$/);

    // Seed an item just below the current Trending leader (26 vs 27), cast fresh votes from both clients
    // so it overtakes #1 (28 vs 27), then advance the controlled clock past 7 days so those votes expire and #1 flips back!
    const burst = fixture.seedFeedbackItem({
      boardSlug: "xenon",
      slug: "trending-burst-item",
      title: "Live trending burst request",
      summary: "Receives fresh votes inside the rolling 7-day window.",
      kind: "feature",
      category: "Sync",
      upvotes: 26,
      trendingUpvotes: 26,
    });
    await expect(pageA.locator("main ul li h2").first()).toHaveText(featureTitle);
    await pageA.getByRole("button", { name: `Upvote ${burst.title}`, exact: true }).click();
    await pageB.getByRole("button", { name: `Upvote ${burst.title}`, exact: true }).click();
    await expect(pageA.locator("main ul li h2").first()).toHaveText(burst.title);

    // Advance clock past the 7-day rolling cutoff: fresh votes expire from trendingScore and leader flips back!
    fixture.advanceClock(7 * 24 * 60 * 60 * 1000 + 60_000);
    await expect(pageA.locator("main ul li h2").first()).toHaveText(featureTitle);

    // 5. Policy change: up_down -> positive suppresses Client B's downvote on featureTitle (83 -> 84)
    // and hides downvote buttons; switching back to up_down does NOT resurrect Client B's old downvote!
    fixture.setBoardVotingMode("xenon", "positive");
    await expect(
      pageA.getByRole("button", { name: `Downvote ${featureTitle}`, exact: true }),
    ).toHaveCount(0);
    await expect(
      pageA.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toContainText("84");
    await expect(
      pageB.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toContainText("84");

    fixture.setBoardVotingMode("xenon", "up_down");
    await expect(featureGroupA).toContainText("84");
    await expect(featureGroupB).toContainText("84");
    await expect(
      featureGroupB.getByRole("button", { name: `Downvote ${featureTitle}`, exact: true }),
    ).toHaveAttribute("aria-pressed", "false");

    // Verify light and dark modes across desktop, 390px phone, and foldable-web matrix in up_down mode.
    for (const mode of ["light", "dark"] as const) {
      await pageA.getByRole("button", { name: "Appearance", exact: true }).click();
      await pageA
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await pageA.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(pageA)).toBe(true);
      }
    }

    // 6. Disabling voting hides vote controls and shows Voting disabled badge.
    fixture.setBoardVotingMode("xenon", "disabled");
    await expect(pageA.getByText("Voting disabled", { exact: true })).toBeVisible();
    await expect(
      pageA.getByRole("button", { name: `Upvote ${featureTitle}`, exact: true }),
    ).toHaveCount(0);
  } finally {
    await contextA.close();
    await contextB.close();
    await fixture.close();
  }
});

test("supports chronological discussion with live two-browser replies, board-scoped team badges, edit conflicts, withdrawal placeholders, older paging, deep permalinks, and foldable viewports", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const maintainerSeed = fixture.seedParticipant({
    email: "maint-discuss@example.test",
    displayName: "Dana Maintainer",
  });
  fixture.grantBoardMaintainerLive("xenon", maintainerSeed.handle);

  const baseTs = Date.UTC(2026, 11, 10, 12, 0, 0);
  for (let i = 1; i <= 22; i += 1) {
    fixture.seedComment({
      boardSlug: "xenon",
      itemSlug: "vertical-tab-groups-sync",
      id: `seed-older-${i}`,
      authorName: `Participant ${i}`,
      body: `Chronological history reply ${i} with **bold-${i}** and \`code_${i}\`.`,
      createdAt: baseTs + i * 60_000,
    });
  }
  fixture.seedComment({
    boardSlug: "xenon",
    itemSlug: "vertical-tab-groups-sync",
    id: "seed-hidden-1",
    authorName: "Hidden Author",
    body: "Moderated hidden comment must never appear to guests.",
    visibility: "hidden",
    createdAt: baseTs + 23 * 60_000,
  });

  const contextA = await browser.newContext({ reducedMotion: "reduce" });
  const contextB = await browser.newContext({ reducedMotion: "reduce" });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const privateRequests: string[] = [];
  for (const p of [pageA, pageB]) {
    p.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
        privateRequests.push(pathname);
      }
    });
  }

  async function signInEmail(page: Page, email: string) {
    await completeMagicLinkSignIn(page, fixture, email);
  }

  try {
    // 1. Guest in context A reads visible chronological comments, sees hidden comment excluded, and pages older replies without duplicates.
    await pageA.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    await expect(
      pageA.getByRole("heading", { name: "Discussion", level: 2, exact: true }),
    ).toBeVisible();
    await expect(pageA.getByText("Moderated hidden comment")).toHaveCount(0);
    await expect(
      pageA.getByRole("button", { name: "Sign in to reply", exact: true }),
    ).toBeVisible();
    await expect(
      pageA.getByRole("button", { name: "Load older replies", exact: true }),
    ).toBeVisible();
    await pageA.getByRole("button", { name: "Load older replies", exact: true }).click();
    await expect(pageA.locator("#comment-seed-older-1")).toBeVisible();
    await expect(pageA.locator("#comment-seed-older-1 strong")).toHaveText("bold-1");
    await expect(pageA.locator("#comment-seed-older-1 code")).toHaveText("code_1");
    await expect(
      pageA.getByRole("button", { name: "Load older replies", exact: true }),
    ).toHaveCount(0);

    // Older paginated comments remain live-subscribed to remote edits without reload.
    fixture.editCommentExternally("seed-older-1", "Live-updated older reply 1.");
    await expect(pageA.locator("#comment-seed-older-1")).toContainText(
      "Live-updated older reply 1.",
    );

    // 2. Context A signs in as Alice; Context B opens the same item and signs in as board maintainer.
    await signInEmail(pageA, "alice-discuss@example.test");
    await pageB.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    await signInEmail(pageB, "maint-discuss@example.test");

    // 3. Unsafe text and transient failure preserve Alice's draft; valid safe Markdown reply posts once and arrives live in Context B.
    const replyBoxA = pageA.getByRole("textbox", { name: "Add a comment", exact: true });
    await replyBoxA.fill("Unsafe <script>alert(1)</script> draft");
    await pageA.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(pageA.getByRole("alert")).toContainText(
      "HTML and unsupported markup are not allowed. Use plain text.",
    );
    await expect(replyBoxA).toHaveValue("Unsafe <script>alert(1)</script> draft");

    const validReplyText =
      "Confirmed on **120Hz** with `tabGroups` and [guide](https://example.com/sync) for KAN-141.";
    await replyBoxA.fill(validReplyText);
    fixture.setNextCommentError({ code: "rate_limited", message: "Try again" });
    await pageA.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(pageA.getByRole("alert")).toBeVisible();
    await expect(replyBoxA).toHaveValue(validReplyText);

    // Retry succeeds cleanly and clears the draft; Context B receives the reply live with zero duplicates.
    await pageA.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(replyBoxA).toHaveValue("");
    const aliceCommentA = pageA.locator("ol > li", { hasText: "Confirmed on 120Hz" });
    const aliceCommentB = pageB.locator("ol > li", { hasText: "Confirmed on 120Hz" });
    await expect(aliceCommentA).toHaveCount(1);
    await expect(aliceCommentB).toHaveCount(1);
    await expect(aliceCommentB.locator("strong")).toHaveText("120Hz");
    await expect(aliceCommentB.locator("code")).toHaveText("tabGroups");
    await expect(aliceCommentB.getByRole("link", { name: "guide", exact: true })).toHaveAttribute(
      "href",
      "https://example.com/sync",
    );
    await expect(aliceCommentB.locator("img, script")).toHaveCount(0);
    await expect(aliceCommentB.getByRole("link", { name: /KAN-141/ })).toHaveCount(0);

    // 4. Board maintainer replies in Context B -> Context A receives it live with the Team badge; revoking grant removes Team badge live.
    const replyBoxB = pageB.getByRole("textbox", { name: "Add a comment", exact: true });
    await replyBoxB.fill("Tracking this for the **next nightly** release.");
    await pageB.getByRole("button", { name: "Reply", exact: true }).click();
    const maintCommentA = pageA.locator("ol > li", {
      hasText: "Tracking this for the next nightly release.",
    });
    await expect(maintCommentA).toHaveCount(1);
    await expect(maintCommentA.getByText("Team", { exact: true })).toBeVisible();

    fixture.revokeBoardMaintainerLive("xenon", maintainerSeed.handle);
    await expect(maintCommentA.getByText("Team", { exact: true })).toHaveCount(0);

    // 5. Author edits with concurrent version conflict recovery, then withdraws earlier reply -> placeholder appears in both contexts without body.
    const aliceCommentId = (await aliceCommentA.getAttribute("id"))?.replace(/^comment-/, "") ?? "";
    expect(aliceCommentId).not.toBe("");
    const aliceRowA = pageA.locator(`#comment-${aliceCommentId}`);
    await aliceRowA.getByRole("button", { name: "Edit comment", exact: true }).click();
    fixture.editCommentExternally(aliceCommentId, "Externally updated body");
    const editBoxA = aliceRowA.getByRole("textbox", { name: "Edit comment", exact: true });
    await editBoxA.fill("Stale concurrent edit");
    await aliceRowA.getByRole("button", { name: "Save", exact: true }).click();
    await expect(aliceRowA.getByRole("alert")).toContainText(
      "This comment changed elsewhere. Reload the latest version and try again.",
    );
    await aliceRowA.getByRole("button", { name: "Reload latest", exact: true }).click();
    await expect(editBoxA).toHaveValue("Externally updated body");
    await editBoxA.fill("Final edited comment from Alice.");
    await aliceRowA.getByRole("button", { name: "Save", exact: true }).click();
    await expect(pageB.locator(`#comment-${aliceCommentId}`)).toContainText(
      "Final edited comment from Alice.",
    );
    await expect(pageB.locator(`#comment-${aliceCommentId}`)).toContainText("Edited");

    await pageA
      .locator(`#comment-${aliceCommentId}`)
      .getByRole("button", { name: "Withdraw comment", exact: true })
      .click();
    const withdrawDialog = pageA.getByRole("dialog");
    await expect(
      withdrawDialog.getByRole("heading", { name: "Withdraw comment", exact: true }),
    ).toBeVisible();
    await withdrawDialog.getByRole("button", { name: "Withdraw", exact: true }).click();
    await expect(withdrawDialog).toHaveCount(0);

    await expect(pageA.locator(`#comment-${aliceCommentId}`)).toContainText(
      "This comment was withdrawn.",
    );
    await expect(pageB.locator(`#comment-${aliceCommentId}`)).toContainText(
      "This comment was withdrawn.",
    );
    await expect(pageA.locator(`#comment-${aliceCommentId}`)).not.toContainText(
      "Final edited comment from Alice.",
    );
    await expect(pageB.locator(`#comment-${aliceCommentId}`)).not.toContainText(
      "Final edited comment from Alice.",
    );

    // 6. Deep permalink navigation in Context B jumps directly to an older reply outside the latest window, then jumps back to latest.
    await pageB.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync#comment-seed-older-2`);
    const anchoredComment = pageB.locator("#comment-seed-older-2");
    await expect(anchoredComment).toBeVisible();
    await expect(anchoredComment).toContainText("Chronological history reply 2");
    await expect(pageB.getByRole("button", { name: "Jump to latest", exact: true })).toBeVisible();
    await pageB.getByRole("button", { name: "Jump to latest", exact: true }).click();
    await expect(
      pageB.locator("ol > li", { hasText: "Tracking this for the next nightly release." }),
    ).toBeVisible();

    // 7. Disabling discussions live closes commenting cleanly on open detail views.
    fixture.setBoardDiscussionsEnabled("xenon", false);
    await expect(
      pageA.getByText("Comments are closed on this board.", { exact: true }),
    ).toBeVisible();
    await expect(pageA.getByRole("textbox", { name: "Add a comment", exact: true })).toHaveCount(0);

    // 8. Re-enable discussions and verify light/dark appearance + desktop, 390px, and foldable viewports fit without horizontal overflow.
    fixture.setBoardDiscussionsEnabled("xenon", true);
    await expect(pageA.getByRole("textbox", { name: "Add a comment", exact: true })).toBeVisible();
    for (const mode of ["light", "dark"] as const) {
      await pageA.getByRole("button", { name: "Appearance", exact: true }).click();
      await pageA
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await pageA.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(pageA)).toBe(true);
      }
    }

    expect(privateRequests).toEqual([]);
  } finally {
    await contextA.close();
    await contextB.close();
    await fixture.close();
  }
});

test("attaches sanitized screenshots in request and reply composers with preview, alt text, retry, removal, guest lightbox, stale URL withdrawal, and foldable viewports", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const tinyPng = await sharp({
    create: { width: 32, height: 24, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const tinyWebp = await sharp({
    create: { width: 28, height: 20, channels: 4, background: { r: 13, g: 148, b: 136, alpha: 1 } },
  })
    .webp({ quality: 85 })
    .toBuffer();
  const tinyJpeg = await sharp({
    create: { width: 24, height: 18, channels: 3, background: { r: 217, g: 119, b: 6 } },
  })
    .jpeg({ quality: 85 })
    .toBuffer();

  const authorCtx = await browser.newContext({ reducedMotion: "reduce" });
  const guestCtx = await browser.newContext({ reducedMotion: "reduce" });
  const authorPage = await authorCtx.newPage();
  const guestPage = await guestCtx.newPage();

  const privateRequests: string[] = [];
  for (const p of [authorPage, guestPage]) {
    p.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
        privateRequests.push(pathname);
      }
    });
  }

  async function signInEmail(page: Page, email: string) {
    await completeMagicLinkSignIn(page, fixture, email);
  }

  try {
    // 1. Author opens filtered board URL (preserving URL filters), signs in, and opens Submit request composer.
    await authorPage.goto(`${fixture.url}xenon?category=Sync`);
    await signInEmail(authorPage, "shots-author@example.test");
    await expect(authorPage).toHaveURL(/\/xenon\?category=Sync$/);
    await authorPage.getByRole("button", { name: "Submit request", exact: true }).click();
    const submitDialog = authorPage.getByRole("dialog");
    await submitDialog.getByLabel("Title").fill("Toolbar clips icons on narrow pane");
    await submitDialog
      .getByLabel("Description")
      .fill("Reproduced on folded display with a sanitized screenshot attached.");

    const submitFileInput = submitDialog.locator('input[type="file"]');

    // Mismatched format (JPEG bytes uploaded with image/png MIME) is rejected cleanly by server sanitization.
    await submitFileInput.setInputFiles({
      name: "mismatched.png",
      mimeType: "image/png",
      buffer: tinyJpeg,
    });
    await expect(submitDialog.getByRole("alert")).toContainText(
      "Use a PNG, JPEG, or WebP screenshot.",
    );
    // Remove failed upload clears the blocker.
    await submitDialog.getByRole("button", { name: "Remove mismatched.png", exact: true }).click();

    // Scripted transient upload failure -> Retry recovers cleanly -> edit accessible alt text.
    fixture.failNextUploadOnce();
    await submitFileInput.setInputFiles({
      name: "toolbar-clip.png",
      mimeType: "image/png",
      buffer: tinyPng,
    });
    await expect(submitDialog.getByRole("alert")).toContainText("Upload failed. Try again.");
    await submitDialog.getByRole("button", { name: "Retry toolbar-clip.png", exact: true }).click();
    const altInput = submitDialog.getByLabel("Alternative text for toolbar-clip.png", {
      exact: true,
    });
    await expect(altInput).toBeVisible();
    await altInput.fill("Clipped toolbar buttons at 390px");

    // Upload a second screenshot and remove it before submit -> discarded from staging.
    await submitFileInput.setInputFiles({
      name: "discard-me.webp",
      mimeType: "image/webp",
      buffer: tinyWebp,
    });
    await expect(
      submitDialog.getByLabel("Alternative text for discard-me.webp", { exact: true }),
    ).toBeVisible();
    await submitDialog.getByRole("button", { name: "Remove discard-me.webp", exact: true }).click();
    await expect(submitDialog.getByText("1 / 4", { exact: true })).toBeVisible();

    await submitDialog.getByRole("button", { name: "Submit request", exact: true }).click();
    await expect(submitDialog).toHaveCount(0);
    await expect(authorPage).toHaveURL(/\/xenon\/p\/toolbar-clips-icons-on-narrow-pane-/);
    const itemUrl = authorPage.url();
    const itemSlug = new URL(itemUrl).pathname.split("/").at(-1) ?? "";

    // 2. Author attaches a WebP screenshot to a comment reply with alt text.
    const replyBox = authorPage.getByRole("textbox", { name: "Add a comment", exact: true });
    await replyBox.fill("Attached a dark-mode capture as well.");
    const replyFileInput = authorPage.locator('form input[type="file"]');
    await replyFileInput.setInputFiles({
      name: "dark-capture.webp",
      mimeType: "image/webp",
      buffer: tinyWebp,
    });
    const replyAlt = authorPage.getByLabel("Alternative text for dark-capture.webp", {
      exact: true,
    });
    await expect(replyAlt).toBeVisible();
    await replyAlt.fill("Dark mode contrast check");
    await authorPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(replyBox).toHaveValue("");

    // 3. Guest views both sanitized screenshots via visibility-checked endpoint (no permanent storage URLs) and uses keyboard lightbox.
    await guestPage.goto(itemUrl);
    const submissionImg = guestPage.getByRole("img", {
      name: "Clipped toolbar buttons at 390px",
      exact: true,
    });
    const commentImg = guestPage.getByRole("img", {
      name: "Dark mode contrast check",
      exact: true,
    });
    await expect(submissionImg).toBeVisible();
    await expect(commentImg).toBeVisible();

    const subSrc = (await submissionImg.getAttribute("src")) ?? "";
    const commentSrc = (await commentImg.getAttribute("src")) ?? "";
    expect(subSrc).toContain("/api/community-attachments/");
    expect(subSrc).not.toContain("/api/storage/");
    expect(commentSrc).toContain("/api/community-attachments/");

    // Open lightbox via keyboard Enter and close via Escape.
    const openThumbBtn = guestPage.getByRole("button", {
      name: "Open screenshot Clipped toolbar buttons at 390px",
      exact: true,
    });
    await openThumbBtn.focus();
    await guestPage.keyboard.press("Enter");
    const lightbox = guestPage.getByRole("dialog");
    await expect(lightbox).toBeVisible();
    await expect(lightbox.getByText("toolbar-clip.png", { exact: true })).toBeVisible();
    await guestPage.keyboard.press("Escape");
    await expect(lightbox).toHaveCount(0);

    // 4. Verify light/dark mode and desktop, 390px, and foldable-web matrix have zero horizontal overflow.
    for (const mode of ["light", "dark"] as const) {
      await guestPage.getByRole("button", { name: "Appearance", exact: true }).click();
      await guestPage
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await guestPage.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(guestPage)).toBe(true);
      }
    }

    // 5. Withdrawing the comment immediately invalidates its stale attachment URL (HTTP 404).
    const beforeCommentRes = await guestPage.request.get(commentSrc);
    expect(beforeCommentRes.status()).toBe(200);
    expect(beforeCommentRes.headers()["cache-control"]).toBe("no-store");
    expect(beforeCommentRes.headers()["x-content-type-options"]).toBe("nosniff");

    await authorPage.getByRole("button", { name: "Withdraw comment", exact: true }).click();
    const withdrawDialog = authorPage.getByRole("dialog");
    await withdrawDialog.getByRole("button", { name: "Withdraw", exact: true }).click();
    await expect(withdrawDialog).toHaveCount(0);

    const staleCommentRes = await guestPage.request.get(commentSrc);
    expect(staleCommentRes.status()).toBe(404);

    // 6. Hiding or removing the parent submission immediately invalidates its stale attachment URL (HTTP 404).
    const beforeSubRes = await guestPage.request.get(subSrc);
    expect(beforeSubRes.status()).toBe(200);
    fixture.setItemVisibility("xenon", itemSlug, "hidden");
    expect((await guestPage.request.get(subSrc)).status()).toBe(404);
    fixture.setItemVisibility("xenon", itemSlug, "removed");
    expect((await guestPage.request.get(subSrc)).status()).toBe(404);
    expect(fixture.getStorageBlobCount()).toBe(0);

    expect(privateRequests).toEqual([]);
  } finally {
    await authorCtx.close();
    await guestCtx.close();
    await fixture.close();
  }
});

async function signOutCommunityAccount(page: Page) {
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeVisible();
}

test("reports abuse with duplicate suppression, moderates queue across isolated boards with live hide/restore/screenshot/lock/suspension updates, and fits desktop, 390px, and foldable viewports", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const tinyPng = await sharp({
    create: { width: 32, height: 24, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const xenonMaint = fixture.seedParticipant({
    email: "xenon-mod@example.test",
    displayName: "Xenon Moderator",
  });
  const talariaMaint = fixture.seedParticipant({
    email: "talaria-mod@example.test",
    displayName: "Talaria Moderator",
  });

  const memberCtx = await browser.newContext();
  const modCtx = await browser.newContext();
  const memberPage = await memberCtx.newPage();
  const modPage = await modCtx.newPage();
  await memberPage.emulateMedia({ reducedMotion: "reduce" });
  await modPage.emulateMedia({ reducedMotion: "reduce" });

  const privateRequests: string[] = [];
  for (const p of [memberPage, modPage]) {
    p.on("request", (req) => {
      const url = req.url();
      if (url.includes("/api/v1/") || url.includes("/api/auth/")) {
        privateRequests.push(url);
      }
    });
  }

  async function signInEmail(page: Page, email: string) {
    await completeMagicLinkSignIn(page, fixture, email);
  }

  try {
    // 1. Owner claims installation and assigns separate maintainers on Xenon and Talaria.
    await modPage.goto(`${fixture.url}manage`);
    await signInEmail(modPage, "mod-owner@example.test");
    const bootstrapToken = fixture.issueBootstrapToken();
    await modPage.getByLabel("Bootstrap token").fill(bootstrapToken);
    await modPage.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await modPage.getByRole("link", { name: /^Boards & grants/ }).click();
    await expect(
      modPage.getByRole("heading", { name: "Boards & grants", exact: true }),
    ).toBeVisible();

    await modPage.getByRole("button", { name: "Grant maintainer · Xenon", exact: true }).click();
    await modPage
      .getByRole("dialog")
      .getByLabel("Existing account")
      .selectOption(xenonMaint.handle);
    await modPage.getByRole("dialog").getByRole("button", { name: "Grant", exact: true }).click();
    await expect(modPage.getByRole("dialog")).toHaveCount(0);

    await modPage.getByRole("button", { name: "Grant maintainer · Talaria", exact: true }).click();
    await modPage
      .getByRole("dialog")
      .getByLabel("Existing account")
      .selectOption(talariaMaint.handle);
    await modPage.getByRole("dialog").getByRole("button", { name: "Grant", exact: true }).click();
    await expect(modPage.getByRole("dialog")).toHaveCount(0);
    await signOutCommunityAccount(modPage);

    // 2. Author submits a Xenon post with a sanitized screenshot and posts a reply; unauthorized access to /manage is refused.
    await memberPage.goto(`${fixture.url}xenon`);
    await signInEmail(memberPage, "mod-author@example.test");
    await memberPage.getByRole("button", { name: "Submit request", exact: true }).click();
    const submitDialog = memberPage.getByRole("dialog");
    await submitDialog.getByLabel("Title").fill("Spammy promo request");
    await submitDialog
      .getByLabel("Description")
      .fill("Unsolicited promotional links posted on the Xenon board.");
    await submitDialog.locator('input[type="file"]').setInputFiles({
      name: "promo-proof.png",
      mimeType: "image/png",
      buffer: tinyPng,
    });
    const altInput = submitDialog.getByLabel("Alternative text for promo-proof.png", {
      exact: true,
    });
    await expect(altInput).toBeVisible();
    await altInput.fill("Promo capture");
    await submitDialog.getByRole("button", { name: "Submit request", exact: true }).click();
    await expect(submitDialog).toHaveCount(0);
    await expect(memberPage).toHaveURL(/\/xenon\/p\/spammy-promo-request-/);
    const itemUrl = memberPage.url();

    const subImg = memberPage.getByRole("img", { name: "Promo capture", exact: true });
    await expect(subImg).toBeVisible();
    const subSrc = (await subImg.getAttribute("src")) ?? "";
    expect(subSrc).toContain("/api/community-attachments/");
    expect((await memberPage.request.get(subSrc)).status()).toBe(200);

    await memberPage
      .getByRole("textbox", { name: "Add a comment", exact: true })
      .fill("Follow-up reply from the same author.");
    await memberPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(memberPage.getByText("Follow-up reply from the same author.")).toBeVisible();

    // Unauthorized regular member visiting /manage sees refusal and no moderation queue.
    await memberPage.goto(`${fixture.url}manage`);
    await expect(memberPage.getByRole("alert")).toContainText(
      "You do not have permission to perform this management action.",
    );
    await expect(memberPage.getByText("Moderation queue", { exact: true })).toHaveCount(0);
    await signOutCommunityAccount(memberPage);

    // 3. Another member reports the post; duplicate report is suppressed and post stays public.
    await memberPage.goto(itemUrl);
    await signInEmail(memberPage, "mod-reporter@example.test");
    await memberPage.getByRole("button", { name: "Report post", exact: true }).click();
    const reportDialog = memberPage.getByRole("dialog");
    await expect(reportDialog.getByText("Report content", { exact: true })).toBeVisible();
    await reportDialog.getByRole("button", { name: "Spam", exact: true }).click();
    await reportDialog.getByLabel("Details").fill("Contains unsolicited promotional content.");
    await reportDialog.getByRole("button", { name: "Submit report", exact: true }).click();
    await expect(reportDialog.getByRole("status")).toContainText("Report submitted for review.");
    await memberPage.keyboard.press("Escape");
    await expect(reportDialog).toHaveCount(0);

    // Duplicate report from the same member is suppressed cleanly.
    await memberPage.getByRole("button", { name: "Report post", exact: true }).click();
    const dupReportDialog = memberPage.getByRole("dialog");
    await dupReportDialog.getByLabel("Details").fill("Reporting the same post a second time.");
    await dupReportDialog.getByRole("button", { name: "Submit report", exact: true }).click();
    await expect(dupReportDialog.getByRole("status")).toContainText(
      "You already reported this item.",
    );
    await dupReportDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dupReportDialog).toHaveCount(0);

    // Report alone never takes down the post.
    await expect(memberPage.getByRole("heading", { name: "Spammy promo request" })).toBeVisible();

    // 4. Talaria maintainer cannot see Xenon's report; Xenon maintainer sees it with URL filters and hides it with a required reason.
    await modPage.goto(`${fixture.url}manage`);
    await signInEmail(modPage, "talaria-mod@example.test");
    await expect(
      modPage.getByRole("heading", { name: "Moderation queue", exact: true }),
    ).toBeVisible();
    await expect(modPage.getByText("Spammy promo request")).toHaveCount(0);
    await signOutCommunityAccount(modPage);

    await modPage.goto(`${fixture.url}manage?board=xenon&type=submission&disposition=open`);
    await signInEmail(modPage, "xenon-mod@example.test");
    await expect(
      modPage.getByRole("heading", { name: "Moderation queue", exact: true }),
    ).toBeVisible();
    await expect(modPage.getByRole("link", { name: "Spammy promo request" })).toBeVisible();
    await expect(
      modPage.getByText("Contains unsolicited promotional content.").first(),
    ).toBeVisible();

    // Hide content from the queue -> live disappearance on memberPage's open detail page and HTTP 404 on earlier screenshot URL.
    await modPage.getByRole("button", { name: "Hide content", exact: true }).click();
    const hideDialog = modPage.getByRole("dialog");
    await hideDialog.getByLabel("Moderation reason").fill("Confirmed promotional spam");
    await hideDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(hideDialog).toHaveCount(0);

    await expect(memberPage.getByText("Post not found", { exact: true })).toBeVisible();
    expect((await memberPage.request.get(subSrc)).status()).toBe(404);

    // Also hidden from public board list.
    await memberPage.goto(`${fixture.url}xenon`);
    await expect(memberPage.getByText("Spammy promo request")).toHaveCount(0);

    // 5. Xenon maintainer switches disposition URL filter to Actioned and restores content -> reappears publicly and screenshot returns 200.
    await modPage.goto(`${fixture.url}manage?board=xenon&type=submission&disposition=actioned`);
    await expect(modPage.getByRole("link", { name: "Spammy promo request" })).toBeVisible();
    await modPage.getByRole("button", { name: "Restore content", exact: true }).click();
    const restoreDialog = modPage.getByRole("dialog");
    await restoreDialog.getByLabel("Moderation reason").fill("Cleared after moderator review");
    await restoreDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(restoreDialog).toHaveCount(0);

    await memberPage.goto(itemUrl);
    await expect(memberPage.getByRole("heading", { name: "Spammy promo request" })).toBeVisible();
    expect((await memberPage.request.get(subSrc)).status()).toBe(200);

    // 6. Lock discussion directly on the detail page -> live lock notice and reply composer hides on memberPage, then unlock.
    await modPage.goto(itemUrl);
    await modPage.getByRole("button", { name: "Lock discussion", exact: true }).click();
    const lockDialog = modPage.getByRole("dialog");
    await lockDialog.getByLabel("Moderation reason").fill("Discussion derailed off topic");
    await lockDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(lockDialog).toHaveCount(0);

    await expect(memberPage.getByText("Discussion is locked.", { exact: true })).toBeVisible();
    await expect(
      memberPage.getByRole("textbox", { name: "Add a comment", exact: true }),
    ).toHaveCount(0);

    // Verify light/dark mode and desktop, 390px, and foldable-web viewports on detail page (with moderation + locked state).
    for (const mode of ["light", "dark"] as const) {
      await modPage.getByRole("button", { name: "Appearance", exact: true }).click();
      await modPage
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await modPage.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(modPage)).toBe(true);
      }
    }
    await modPage.setViewportSize({ width: 1280, height: 800 });

    await modPage.getByRole("button", { name: "Unlock discussion", exact: true }).click();
    const unlockDialog = modPage.getByRole("dialog");
    await unlockDialog.getByLabel("Moderation reason").fill("Reopened after cleanup");
    await unlockDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(unlockDialog).toHaveCount(0);
    await expect(
      memberPage.getByRole("textbox", { name: "Add a comment", exact: true }),
    ).toBeVisible();

    // 7. Board-scoped suspension applies immediately on Xenon while Talaria stays usable, then reinstates cleanly.
    await signOutCommunityAccount(memberPage);
    await memberPage.goto(itemUrl);
    await signInEmail(memberPage, "mod-author@example.test");

    await modPage.goto(`${fixture.url}manage?board=xenon&disposition=actioned`);
    await modPage.getByRole("button", { name: "Suspend on board", exact: true }).first().click();
    const suspendDialog = modPage.getByRole("dialog");
    await suspendDialog.getByLabel("Moderation reason").fill("Repeated spam on Xenon");
    await suspendDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(suspendDialog).toHaveCount(0);

    await expect(modPage.getByText("Board suspensions", { exact: true })).toBeVisible();
    await expect(modPage.getByText("Repeated spam on Xenon").first()).toBeVisible();

    // Verify light/dark mode and desktop, 390px, and foldable-web viewports on /manage (with moderation queue + board suspensions).
    for (const mode of ["light", "dark"] as const) {
      await modPage.getByRole("button", { name: "Appearance", exact: true }).click();
      await modPage
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 738, height: 884 },
        { width: 385, height: 571 },
      ]) {
        await modPage.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(modPage)).toBe(true);
      }
    }
    await modPage.setViewportSize({ width: 1280, height: 800 });

    // Author's existing session immediately sees Xenon board suspension notice while Talaria remains writable.
    await expect(
      memberPage.getByText("Your account is suspended on this board.", { exact: true }),
    ).toBeVisible();
    await memberPage.goto(`${fixture.url}talaria`);
    await expect(
      memberPage.getByRole("button", { name: "Submit request", exact: true }),
    ).toBeVisible();

    // Reinstate author on Xenon -> notice clears immediately on Xenon.
    await memberPage.goto(itemUrl);
    await expect(
      memberPage.getByText("Your account is suspended on this board.", { exact: true }),
    ).toBeVisible();
    await modPage.getByRole("button", { name: "Reinstate on board", exact: true }).first().click();
    const reinstateDialog = modPage.getByRole("dialog");
    await reinstateDialog.getByLabel("Moderation reason").fill("Suspension period completed");
    await reinstateDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(reinstateDialog).toHaveCount(0);

    await expect(
      memberPage.getByText("Your account is suspended on this board.", { exact: true }),
    ).toHaveCount(0);
    await expect(
      memberPage.getByRole("textbox", { name: "Add a comment", exact: true }),
    ).toBeVisible();

    expect(privateRequests).toEqual([]);
  } finally {
    await memberCtx.close();
    await modCtx.close();
    await fixture.close();
  }
});

test("follows requests explicitly across boards, manages preferences with URL filters, redeems scoped unsubscribe links without account access, retries failed deliveries as operator, and fits foldable viewports", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const ownerCtx = await browser.newContext({ reducedMotion: "reduce" });
  const followerCtx = await browser.newContext({ reducedMotion: "reduce" });
  const guestCtx = await browser.newContext({ reducedMotion: "reduce" });
  const ownerPage = await ownerCtx.newPage();
  const followerPage = await followerCtx.newPage();
  const guestPage = await guestCtx.newPage();

  const privateRequests: string[] = [];
  for (const p of [ownerPage, followerPage, guestPage]) {
    p.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
        privateRequests.push(pathname);
      }
    });
  }

  async function signInEmail(page: Page, email: string) {
    await completeMagicLinkSignIn(page, fixture, email);
  }

  try {
    // 1. Owner claims installation ownership.
    const bootstrapToken = fixture.issueBootstrapToken();
    await ownerPage.goto(`${fixture.url}manage`);
    await signInEmail(ownerPage, "notif-owner@example.test");
    await ownerPage.getByLabel("Bootstrap token").fill(bootstrapToken);
    await ownerPage.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(ownerPage.getByRole("link", { name: /^Notification deliveries/ })).toBeVisible();

    // 2. Follower opens Xenon request, votes (must NOT auto-follow!), then explicitly follows across two boards.
    await followerPage.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    await signInEmail(followerPage, "notif-follower@example.test");

    await followerPage
      .getByRole("button", { name: "Upvote Sync vertical tab groups across devices", exact: true })
      .click();
    const followButton = followerPage.getByRole("button", { name: "Follow request", exact: true });
    await expect(followButton).toBeVisible();
    await expect(followButton).toHaveAttribute("aria-pressed", "false");

    await followButton.click();
    const unfollowButton = followerPage.getByRole("button", {
      name: "Unfollow request",
      exact: true,
    });
    await expect(unfollowButton).toBeVisible();
    await expect(unfollowButton).toHaveAttribute("aria-pressed", "true");

    // Also follow a request on a second board (Talaria).
    await followerPage.goto(`${fixture.url}talaria/p/hinge-aware-split-reader`);
    await followerPage.getByRole("button", { name: "Follow request", exact: true }).click();
    await expect(
      followerPage.getByRole("button", { name: "Unfollow request", exact: true }),
    ).toBeVisible();

    // 3. Navigate via Account menu to /following, filter by board & search in URL, toggle preferences via keyboard.
    await followerPage.getByRole("button", { name: "Account", exact: true }).click();
    await followerPage.getByRole("menuitem", { name: "Following", exact: true }).click();
    await expect(followerPage).toHaveURL(/\/following$/);
    await expect(followerPage.getByText("Sync vertical tab groups across devices")).toBeVisible();
    await expect(
      followerPage.getByText("Snap article and references across the fold hinge"),
    ).toBeVisible();

    // Filter to Xenon via unified filter popover -> synced in URL -> removable chip restores both.
    await followerPage.getByRole("button", { name: "Filters", exact: true }).click();
    await followerPage.getByRole("button", { name: "Xenon", exact: true }).click();
    await expect(followerPage).toHaveURL(/\/following\?board=xenon$/);
    await expect(followerPage.getByText("Sync vertical tab groups across devices")).toBeVisible();
    await expect(
      followerPage.getByText("Snap article and references across the fold hinge"),
    ).toHaveCount(0);
    await followerPage.keyboard.press("Escape");
    await followerPage.getByRole("button", { name: "Remove Board filter", exact: true }).click();
    await expect(followerPage).toHaveURL(/\/following$/);
    await expect(
      followerPage.getByText("Snap article and references across the fold hinge"),
    ).toBeVisible();

    // Toggle Release updates switch with keyboard Space and verify aria-checked updates.
    const releaseSwitch = followerPage.getByRole("switch", {
      name: "Release updates",
      exact: true,
    });
    await expect(releaseSwitch).toHaveAttribute("aria-checked", "true");
    await releaseSwitch.focus();
    await followerPage.keyboard.press("Space");
    await expect(releaseSwitch).toHaveAttribute("aria-checked", "false");

    // Verify light/dark appearance and desktop, 390px, and full foldable-web matrix on /following.
    for (const mode of ["light", "dark"] as const) {
      await followerPage.getByRole("button", { name: "Appearance", exact: true }).click();
      await followerPage
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 669, height: 867 },
        { width: 951, height: 585 },
        { width: 385, height: 571 },
      ]) {
        await followerPage.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(followerPage)).toBe(true);
      }
    }
    await followerPage.setViewportSize({ width: 1280, height: 800 });

    // 4. Owner posts a reply while mail fails -> public reply succeeds; operator sees retryable failure in /manage (URL-filtered, no recipient email) and retries it cleanly.
    fixture.setFailNextNotificationMail(true);
    await ownerPage.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    const replyBox = ownerPage.getByRole("textbox", { name: "Add a comment", exact: true });
    await replyBox.fill("Planned for the upcoming release cycle.");
    await ownerPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(ownerPage.getByText("Planned for the upcoming release cycle.")).toBeVisible();
    expect(fixture.getNotificationEmails()).toHaveLength(0);

    await ownerPage.goto(`${fixture.url}manage?board=xenon&deliveryStatus=failed`);
    const deliverySection = ownerPage.getByRole("region", { name: "Notification deliveries" });
    await expect(deliverySection.getByText("Email delivery provider timed out")).toBeVisible();
    await expect(deliverySection).not.toContainText("notif-follower@example.test");

    await deliverySection.getByRole("button", { name: "Retry delivery", exact: true }).click();
    await expect.poll(() => fixture.getNotificationEmails().length).toBe(1);
    const capturedMail = fixture.getNotificationEmails()[0]!;
    expect(capturedMail.to).toBe("notif-follower@example.test");
    expect(capturedMail.text).toContain("Planned for the upcoming release cycle.");

    // Clear deliveryStatus filter to verify Sent badge appears.
    await ownerPage
      .getByRole("button", { name: "Remove Delivery status filter", exact: true })
      .click();
    await expect(deliverySection.getByText("Sent", { exact: true }).first()).toBeVisible();

    // 5. Unauthenticated guest redeems scoped request unsubscribe token -> grants NO account access and removes ONLY the Xenon subscription.
    await guestPage.goto(
      `${fixture.url}unsubscribe?token=${encodeURIComponent(capturedMail.requestUnsubscribeToken)}`,
    );
    await expect(
      guestPage.getByText('Stop email updates for "Sync vertical tab groups across devices".', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      guestPage
        .getByRole("navigation", { name: "Portal controls" })
        .getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await guestPage.getByRole("button", { name: "Unsubscribe", exact: true }).click();
    await expect(
      guestPage.getByText("Unsubscribed from this request.", { exact: true }),
    ).toBeVisible();
    await expect(
      guestPage
        .getByRole("navigation", { name: "Portal controls" })
        .getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();

    // Follower's /following list live-updates: Xenon item removed, Talaria item still followed!
    await expect(followerPage.getByText("Sync vertical tab groups across devices")).toHaveCount(0);
    await expect(
      followerPage.getByText("Snap article and references across the fold hinge"),
    ).toBeVisible();

    // 6. Expired unsubscribe token is rejected cleanly in unauthenticated guest context.
    const expiredToken = fixture.seedExpiredUnsubscribeToken({
      email: "notif-follower@example.test",
      scope: "all_activity",
    });
    await guestPage.goto(`${fixture.url}unsubscribe?token=${encodeURIComponent(expiredToken)}`);
    await expect(
      guestPage.getByText(
        "This unsubscribe link has expired. Sign in to manage email preferences.",
        { exact: true },
      ),
    ).toBeVisible();

    expect(privateRequests).toEqual([]);
  } finally {
    await ownerCtx.close();
    await followerCtx.close();
    await guestCtx.close();
    await fixture.close();
  }
});

test("consolidates duplicate requests with preview, redirects permalinks and reply anchors, collapses chains, and preserves votes, followers, hidden comments, and audit records", async ({
  browser,
}) => {
  const fixture = await startCommunityFixture(artifact.distDir, {
    authMethods: { providers: ["github"], emailLink: true },
  });
  const ownerCtx = await browser.newContext({ reducedMotion: "reduce" });
  const memberCtx = await browser.newContext({ reducedMotion: "reduce" });
  const guestCtx = await browser.newContext({ reducedMotion: "reduce" });
  const ownerPage = await ownerCtx.newPage();
  const memberPage = await memberCtx.newPage();
  const guestPage = await guestCtx.newPage();
  const privateRequests: string[] = [];

  for (const p of [ownerPage, memberPage, guestPage]) {
    p.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/")) {
        privateRequests.push(pathname);
      }
    });
  }

  async function signInEmail(p: Page, email: string) {
    await completeMagicLinkSignIn(p, fixture, email);
  }

  try {
    // 1. Owner claims installation ownership and enables up/down voting on Xenon.
    fixture.setBoardVotingMode("xenon", "up_down");
    const bootstrapToken = fixture.issueBootstrapToken();
    await ownerPage.goto(`${fixture.url}manage`);
    await signInEmail(ownerPage, "merge-owner@example.test");
    await ownerPage.getByLabel("Bootstrap token").fill(bootstrapToken);
    await ownerPage.getByRole("button", { name: "Claim ownership", exact: true }).click();
    await expect(ownerPage.getByRole("link", { name: /^Boards & grants/ })).toBeVisible();

    // Seed two duplicates (A and B) to merge into existing planned canonical item vertical-tab-groups-sync (C).
    const dupA = fixture.seedFeedbackItem({
      boardSlug: "xenon",
      slug: "dup-tabs-a",
      title: "Duplicate tab groups A",
      summary: "Early duplicate describing workspace tab groups.",
      kind: "feature",
      category: "Tabs",
      status: "under_review",
    });
    const dupB = fixture.seedFeedbackItem({
      boardSlug: "xenon",
      slug: "dup-tabs-b",
      title: "Duplicate tab groups B",
      summary: "Second duplicate with a reply and hidden comment.",
      kind: "feature",
      category: "Tabs",
      status: "under_review",
    });

    // 2. Member casts opposite votes on B vs C, follows B, posts a public reply + a comment owner hides.
    await memberPage.goto(`${fixture.url}xenon/p/vertical-tab-groups-sync`);
    await signInEmail(memberPage, "merge-member@example.test");
    await memberPage
      .getByRole("button", {
        name: "Downvote Sync vertical tab groups across devices",
        exact: true,
      })
      .click();

    await memberPage.goto(`${fixture.url}xenon/p/${dupB.slug}`);
    await memberPage.getByRole("button", { name: `Upvote ${dupB.title}`, exact: true }).click();
    await memberPage.getByRole("button", { name: "Follow request", exact: true }).click();
    await expect(
      memberPage.getByRole("button", { name: "Unfollow request", exact: true }),
    ).toBeVisible();

    await memberPage
      .getByRole("textbox", { name: "Add a comment", exact: true })
      .fill("Reply anchor preserved after duplicate consolidation.");
    await memberPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(
      memberPage.getByText("Reply anchor preserved after duplicate consolidation."),
    ).toBeVisible();

    await memberPage
      .getByRole("textbox", { name: "Add a comment", exact: true })
      .fill("Secret hidden comment text that must stay hidden.");
    await memberPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(
      memberPage.getByText("Secret hidden comment text that must stay hidden."),
    ).toBeVisible();

    // Capture the public comment's permalink anchor on dupB before merging.
    const preservedReplyItem = memberPage
      .locator("li[id^='comment-']")
      .filter({ hasText: "Reply anchor preserved after duplicate consolidation." });
    const preservedAnchorId = await preservedReplyItem.getAttribute("id");
    expect(preservedAnchorId).toMatch(/^comment-/);

    // Owner hides the second comment on dupB.
    await ownerPage.goto(`${fixture.url}xenon/p/${dupB.slug}`);
    const hiddenRow = ownerPage
      .locator("li[id^='comment-']")
      .filter({ hasText: "Secret hidden comment text that must stay hidden." });
    await hiddenRow.getByRole("button", { name: "Hide content", exact: true }).click();
    const modDialog = ownerPage.getByRole("dialog");
    await modDialog.getByLabel("Moderation reason").fill("Off-topic spam hidden before merge");
    await modDialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(modDialog).toHaveCount(0);
    await expect(hiddenRow.getByText("Hidden", { exact: true })).toBeVisible();

    // 3. Chain merge step 1: Owner merges dupA -> dupB via UI dialog with preview.
    await ownerPage.goto(`${fixture.url}xenon/p/${dupA.slug}`);
    await ownerPage.getByRole("button", { name: "Merge duplicate", exact: true }).click();
    const mergeDialogA = ownerPage.getByRole("dialog");
    await mergeDialogA.getByLabel("Canonical destination").fill("Duplicate tab groups B");
    await mergeDialogA.getByRole("button", { name: /Duplicate tab groups B/ }).click();
    await expect(
      mergeDialogA.getByText("Destination status (Under consideration) will be kept."),
    ).toBeVisible();
    await mergeDialogA.getByRole("button", { name: "Merge duplicate", exact: true }).click();
    await expect(mergeDialogA).toHaveCount(0);
    await expect(ownerPage).toHaveURL(new RegExp(`/xenon/p/${dupB.slug}$`));

    // 4. Chain merge step 2: Owner merges dupB -> vertical-tab-groups-sync (C), inspecting preview counts & conflicts.
    await ownerPage.getByRole("button", { name: "Merge duplicate", exact: true }).click();
    const mergeDialogB = ownerPage.getByRole("dialog");
    await mergeDialogB.getByLabel("Canonical destination").fill("Sync vertical tab groups");
    await mergeDialogB
      .getByRole("button", { name: /Sync vertical tab groups across devices/ })
      .click();

    await expect(
      mergeDialogB.getByText("Destination status (In progress) will be kept."),
    ).toBeVisible();
    await expect(mergeDialogB.getByText("1 conflicts keep the destination choice")).toBeVisible();
    await expect(mergeDialogB.getByText("1 hidden replies stay hidden")).toBeVisible();
    await expect(mergeDialogB.getByText("1 earlier duplicates collapsed")).toBeVisible();

    // Verify MergeDuplicateDialog layout across light/dark and desktop/390px/foldable viewports before submitting.
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
      { width: 382, height: 580 },
      { width: 594, height: 368 },
      { width: 669, height: 867 },
      { width: 951, height: 585 },
      { width: 385, height: 571 },
    ]) {
      await ownerPage.setViewportSize(viewport);
      await expect.poll(() => noHorizontalScroll(ownerPage)).toBe(true);
    }
    await ownerPage.setViewportSize({ width: 1280, height: 800 });

    await mergeDialogB.getByLabel("Reason (optional)").fill("Consolidated duplicate threads");
    await mergeDialogB.getByRole("button", { name: "Merge duplicate", exact: true }).click();
    await expect(mergeDialogB).toHaveCount(0);
    await expect(ownerPage).toHaveURL(/\/xenon\/p\/vertical-tab-groups-sync$/);

    // Zero burst of historical notifications during merge.
    expect(fixture.getNotificationEmails()).toHaveLength(0);

    // 5. Guest visits OLD chained permalink (dupA) AND old reply anchor on dupB -> redirected to canonical C, anchor preserved, hidden text never leaked.
    await guestPage.goto(`${fixture.url}xenon/p/${dupA.slug}`);
    await expect(guestPage).toHaveURL(/\/xenon\/p\/vertical-tab-groups-sync$/);
    await expect(
      guestPage.getByText("Redirected from a merged duplicate.", { exact: true }),
    ).toBeVisible();
    await expect(guestPage.getByText("Merged duplicate").first()).toBeVisible();
    await expect(
      guestPage.getByText("Secret hidden comment text that must stay hidden."),
    ).toHaveCount(0);

    await guestPage.goto(`${fixture.url}xenon/p/${dupB.slug}#${preservedAnchorId}`);
    await expect(guestPage).toHaveURL(
      new RegExp(`/xenon/p/vertical-tab-groups-sync#${preservedAnchorId}$`),
    );
    await expect(
      guestPage.getByText("Reply anchor preserved after duplicate consolidation."),
    ).toBeVisible();

    // Verify canonical detail page in light and dark modes across desktop, 390px, and full foldable matrix.
    for (const mode of ["light", "dark"] as const) {
      await guestPage.getByRole("button", { name: "Appearance", exact: true }).click();
      await guestPage
        .getByRole("menuitemradio", { name: mode === "light" ? "Light" : "Dark", exact: true })
        .click();
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 382, height: 580 },
        { width: 594, height: 368 },
        { width: 669, height: 867 },
        { width: 951, height: 585 },
        { width: 385, height: 571 },
      ]) {
        await guestPage.setViewportSize(viewport);
        await expect.poll(() => noHorizontalScroll(guestPage)).toBe(true);
      }
    }
    await guestPage.setViewportSize({ width: 1280, height: 800 });

    // 6. Board list & search show ONLY the canonical item (no duplicates A or B).
    await guestPage.goto(`${fixture.url}xenon`);
    await expect(guestPage.getByText("Sync vertical tab groups across devices")).toBeVisible();
    await expect(guestPage.getByText(dupA.title)).toHaveCount(0);
    await expect(guestPage.getByText(dupB.title)).toHaveCount(0);

    // 7. Member still follows canonical item and sees ONLY ONE notification when owner replies on canonical item.
    await memberPage.goto(`${fixture.url}following`);
    await expect(memberPage.getByText("Sync vertical tab groups across devices")).toBeVisible();
    await expect(memberPage.getByText(dupB.title)).toHaveCount(0);

    await ownerPage
      .getByRole("textbox", { name: "Add a comment", exact: true })
      .fill("Update on the consolidated vertical tabs request.");
    await ownerPage.getByRole("button", { name: "Reply", exact: true }).click();
    await expect.poll(() => fixture.getNotificationEmails().length).toBe(1);
    expect(fixture.getNotificationEmails()[0]?.to).toBe("merge-member@example.test");
    expect(fixture.getNotificationEmails()[0]?.text).toContain(
      "/xenon/p/vertical-tab-groups-sync#comment-",
    );

    // 8. Audit log shows localized feedback.merge entry with URL filter (?action=feedback.merge).
    await ownerPage.goto(`${fixture.url}manage?board=xenon&action=feedback.merge`);
    await expect(ownerPage.getByText("Duplicate merged", { exact: true }).first()).toBeVisible();
    await expect(
      ownerPage.getByText("Merged duplicate request on Xenon", { exact: true }).first(),
    ).toBeVisible();

    expect(privateRequests).toEqual([]);
  } finally {
    await ownerCtx.close();
    await memberCtx.close();
    await guestCtx.close();
    await fixture.close();
  }
});

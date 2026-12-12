import { type Browser, type BrowserContext, type Page } from "@playwright/test";
import { z } from "zod";
import { expect, test } from "./test.ts";
import { signIn, useEmailLogin } from "./auth.ts";
import { signOut } from "./controls.ts";
import { fakeOAuthCode } from "../apps/server/src/oauth-provider-fixture.ts";

const choose = "Sign in with Test OIDC";
const idSchema = z.object({ id: z.string() });
// The fake OIDC provider's authorize page, counting visits. It grants `identity`, or reports a
// cancelled sign-in while `deny` is set.
async function answerOIDC(context: BrowserContext, identity = { id: "", email: "" }) {
  const provider = { visits: 0, deny: false };
  await context.route("https://oidc.example.test/authorize**", async (route) => {
    provider.visits++;
    const request = new URL(route.request().url()),
      callback = new URL(request.searchParams.get("redirect_uri") ?? ""),
      state = request.searchParams.get("state") ?? "";
    callback.search = new URLSearchParams(
      provider.deny
        ? { error: "access_denied", state }
        : {
            code: fakeOAuthCode({
              ...identity,
              verified: true,
              nonce: request.searchParams.get("nonce") ?? "",
            }),
            state,
          },
    ).toString();
    await route.fulfill({ status: 302, headers: { Location: callback.href } });
  });
  return provider;
}
// Reports OIDC_AUTO_REDIRECT as on to this browser. sign-in-methods.test.ts covers how the server
// derives the flag from its configuration.
async function autoRedirect(context: BrowserContext) {
  await context.route("**/api/v1/info", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), oidcAutoRedirect: true } });
  });
}
async function guestContext(browser: Browser, baseURL: string | undefined) {
  if (!baseURL) throw new Error("Expected an isolated test server");
  return browser.newContext({ baseURL });
}
// The screen derives a redirect while rendering and disables every choice for it, so enabled
// choices prove no redirect started.
async function expectChoice(guest: Page) {
  await expect(guest.getByRole("button", { name: choose, exact: true })).toBeEnabled();
  await expect(
    guest.getByRole("button", { name: "Use email and password", exact: true }),
  ).toBeEnabled();
}

test("signs a signed-out deep link in through OIDC once and keeps the choice after sign-out", async ({
  page,
  browser,
  baseURL,
}) => {
  await signIn(page);
  const origin = new URL(page.url()).origin,
    email = `oidc-${crypto.randomUUID()}@example.test`,
    password = "Automatic OIDC password 234!";
  const project = idSchema.parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "AUTOSSO", name: "Automatic sign-in" },
      })
    ).json(),
  );
  const ticket = idSchema.parse(
    await (
      await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
        data: { title: "Opened from a shared link" },
      })
    ).json(),
  );
  for (const call of [
    page.request.post("/api/auth/admin/create-user", {
      headers: { Origin: origin },
      data: { email, password, name: "OIDC person", role: "user" },
    }),
    page.request.post(`/api/v1/projects/${project.id}/members`, {
      data: { email, role: "reader" },
    }),
  ])
    expect((await call).ok()).toBe(true);
  const context = await guestContext(browser, baseURL);
  try {
    const provider = await answerOIDC(context, { id: crypto.randomUUID(), email });
    const guest = await context.newPage();
    await guest.goto("/login");
    await useEmailLogin(guest);
    await guest.getByLabel("Email", { exact: true }).fill(email);
    await guest.getByLabel("Password", { exact: true }).fill(password);
    await guest.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(guest.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    await guest.goto("/settings?section=account");
    await guest.getByRole("button", { name: "Link Test OIDC", exact: true }).click();
    await expect(guest.getByText("Linked", { exact: true })).toBeVisible();
    await autoRedirect(context);
    await signOut(guest);
    await expectChoice(guest);
    await guest.reload();
    await expectChoice(guest);
    expect(provider.visits).toBe(1);
    // A new tab opens the link signed out and lands on it signed in, query included.
    const link = `/projects/${project.id}/tickets/${ticket.id}?from=chat`;
    const opened = await context.newPage();
    await opened.goto(link);
    await expect(
      opened.getByRole("heading", { name: "Opened from a shared link", exact: true }),
    ).toBeVisible();
    await expect(opened).toHaveURL(`${origin}${link}`);
    expect(provider.visits).toBe(2);
  } finally {
    await context.close();
  }
});

test("leaves a stable choice with retry when automatic OIDC sign-in fails", async ({
  page,
  browser,
  baseURL,
}) => {
  // The owner exists, so the sign-in screen lists providers instead of setup.
  await signIn(page);
  const context = await guestContext(browser, baseURL);
  try {
    await autoRedirect(context);
    const provider = await answerOIDC(context);
    provider.deny = true;
    const guest = await context.newPage();
    await guest.goto("/projects?from=chat");
    await expect(guest.getByRole("alert")).toContainText("Sign-in was cancelled.");
    await expectChoice(guest);
    await guest.reload();
    await expectChoice(guest);
    expect(provider.visits).toBe(1);
    await guest.getByRole("button", { name: choose, exact: true }).click();
    await expect(guest.getByRole("alert")).toContainText("Sign-in was cancelled.");
    await expectChoice(guest);
    expect(provider.visits).toBe(2);
    // A start the server refuses stops on the choice instead of trying again.
    const failing = await context.newPage();
    let starts = 0;
    await failing.route("**/api/auth/sign-in/social", (route) => {
      starts++;
      return route.fulfill({ status: 500, json: { message: "Provider unavailable" } });
    });
    await failing.goto("/");
    await expect(failing.getByRole("alert")).toContainText("Provider unavailable");
    await expectChoice(failing);
    expect(starts).toBe(1);
    expect(provider.visits).toBe(2);
  } finally {
    await context.close();
  }
});

test("keeps the choice when automatic sign-in is off and at the manual sign-in address", async ({
  page,
  browser,
  baseURL,
}) => {
  // The owner exists, so the sign-in screen lists providers instead of setup.
  await signIn(page);
  const context = await guestContext(browser, baseURL);
  try {
    const provider = await answerOIDC(context);
    const guest = await context.newPage();
    await guest.goto("/projects");
    await expectChoice(guest);
    await autoRedirect(context);
    await guest.goto("/login?manual");
    await expectChoice(guest);
    // An emailed code or reset link keeps the choice after its own form is left.
    await guest.goto("/login?email=coder%40example.test&code=123456");
    await guest.getByRole("button", { name: "Back to sign in", exact: true }).click();
    await expectChoice(guest);
    expect(provider.visits).toBe(0);
  } finally {
    await context.close();
  }
});

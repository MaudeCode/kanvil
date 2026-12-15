import { createHmac } from "node:crypto";
import { expect, test } from "./test.ts";
import { signIn } from "./auth.ts";
import { holdRequests } from "./controls.ts";

// Endpoints under .invalid never resolve, so the browser suite sends nothing off the machine.
test("account channels configure, test, pause, edit, and disconnect", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings?section=notifications");
  await page.getByRole("button", { name: "Add channel", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add channel" });
  await dialog.getByLabel("Name", { exact: true }).fill("Automation hook");
  await dialog.getByRole("combobox", { name: "Type" }).click();
  await page.getByRole("option", { name: "Webhook", exact: true }).click();
  await dialog.getByLabel("Endpoint URL", { exact: true }).fill("https://hooks.kanvil.invalid/in");
  await dialog.getByLabel("Signing secret (optional)", { exact: true }).fill("browser-secret");
  await dialog.getByRole("button", { name: "Save channel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("hooks.kanvil.invalid · Nothing sent yet")).toBeVisible();

  await page.getByRole("button", { name: "Send test to Automation hook" }).click();
  await expect(page.getByText("Test queued")).toBeVisible();
  await expect(page.getByText("Host not found")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Failing", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Pause Automation hook" }).click();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit Automation hook" }).click();
  const edit = page.getByRole("dialog", { name: "Edit channel" });
  await expect(edit.getByLabel("Signing secret (optional)", { exact: true })).toHaveAttribute(
    "placeholder",
    "Saved · leave blank to keep",
  );
  await expect(edit.getByLabel("Signing secret (optional)", { exact: true })).toHaveValue("");
  await edit.getByLabel("Name", { exact: true }).fill("Release hook");
  await edit.getByRole("button", { name: "Save channel" }).click();
  await expect(page.getByText("Release hook", { exact: true })).toBeVisible();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Disconnect Release hook" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Disconnect Release hook" })
    .click();
  await expect(page.getByText("No channels")).toBeVisible();
});

test("project destinations choose events and keep their endpoint secret", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "HOOK", name: "Destinations" } })
  ).json();
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await page.getByRole("button", { name: "Add destination", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add destination" });
  await dialog.getByLabel("Name", { exact: true }).fill("Team chat");
  await dialog
    .getByLabel("Incoming webhook URL", { exact: true })
    .fill("https://hooks.slack.invalid/services/T0/B0/secretpath");
  await dialog.getByRole("checkbox", { name: "Comments" }).click();
  await dialog.getByRole("button", { name: "Save destination" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("hooks.slack.invalid · Nothing sent yet")).toBeVisible();
  await expect(page.getByText("secretpath")).toHaveCount(0);
  const [saved] = await (
    await page.request.get(`/api/v1/projects/${project.id}/destinations`)
  ).json();
  expect(saved).toMatchObject({ kind: "slack", secrets: ["url"], settings: {} });
  expect(saved.events).toEqual(["created", "assignment", "status"]);
});

test("repository connections keep secrets write-only and link verified pull requests", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "REPO", name: "Repositories" } })
  ).json();
  const ticket = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Ship the widget" },
    })
  ).json();
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await page.getByRole("button", { name: "Connect repository", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect repository" });
  await dialog.getByLabel("GitHub repository", { exact: true }).fill("acme/widgets");
  await dialog.getByLabel("Access token", { exact: true }).fill("ghp_browserTestToken");
  await dialog.getByLabel("Webhook secret", { exact: true }).fill("browser-hook-secret");
  await dialog.getByRole("combobox", { name: "Pull request merged" }).click();
  await page.getByRole("option", { name: "Done", exact: true }).click();
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(dialog).toBeHidden();
  // The test server's GitHub API host never resolves, so the access check reports it.
  await expect(page.getByText("Host not found")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("No webhook received")).toBeVisible();
  const [saved] = await (
    await page.request.get(`/api/v1/projects/${project.id}/repositories`)
  ).json();
  expect(saved).toMatchObject({ secrets: ["token", "webhookSecret"], provider: "github" });
  expect(JSON.stringify(saved)).not.toContain("ghp_browserTestToken");

  const body = JSON.stringify({
    action: "closed",
    number: 4,
    pull_request: {
      number: 4,
      html_url: "https://github.com/acme/widgets/pull/4",
      title: "Ship the widget",
      state: "closed",
      draft: false,
      merged: true,
      updated_at: "2030-01-01T10:00:00Z",
      head: { ref: `${ticket.key.toLowerCase()}-ship` },
    },
    repository: { full_name: "acme/widgets", html_url: "https://github.com/acme/widgets" },
  });
  const delivery = await page.request.post(saved.webhookUrl, {
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": crypto.randomUUID(),
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", "browser-hook-secret").update(body).digest("hex")}`,
    },
    data: body,
  });
  expect(delivery.status()).toBe(202);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const links = page.getByRole("region", { name: "Links" });
  await expect(links.getByRole("link", { name: "Ship the widget #4" })).toBeVisible();
  await expect(links.getByText("Pull request · Merged", { exact: true })).toBeVisible();
  const current = await (
    await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticket.id}`)
  ).json();
  expect(current.ticket.status).toBe("done");
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await expect(page.getByText("Webhook received")).toBeVisible();
});

test("self-managed GitLab connections validate their server and link merge requests", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "GLAB", name: "GitLab" } })
  ).json();
  const ticket = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Ship the platform" },
    })
  ).json();
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await page.getByRole("button", { name: "Connect repository", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect repository" });
  await dialog.getByRole("combobox", { name: "Host" }).click();
  await page.getByRole("option", { name: "GitLab", exact: true }).click();
  await dialog.getByLabel("GitLab repository", { exact: true }).fill("acme/platform/widgets");
  await dialog.getByLabel("Access token", { exact: true }).fill("glpat-browserTestToken");
  await dialog.getByLabel("Webhook secret", { exact: true }).fill("browser-gitlab-secret");
  await dialog.getByRole("combobox", { name: "Merge request merged" }).click();
  await page.getByRole("option", { name: "Done", exact: true }).click();
  // Credentials belong in the token field, never in the server URL.
  const server = dialog.getByLabel("Server URL (optional)", { exact: true });
  await server.fill("https://user:secret@gitlab.kanvil.invalid");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(
    dialog.getByText("Put credentials in their own field, not in the URL"),
  ).toBeVisible();
  await server.fill("https://gitlab.kanvil.invalid/");
  await dialog.getByRole("button", { name: "Save repository" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("GitLab · gitlab.kanvil.invalid")).toBeVisible();
  await expect(page.getByText("Host not found")).toBeVisible({ timeout: 20_000 });
  const [saved] = await (
    await page.request.get(`/api/v1/projects/${project.id}/repositories`)
  ).json();
  expect(saved).toMatchObject({
    provider: "gitlab",
    baseUrl: "https://gitlab.kanvil.invalid",
    repository: "acme/platform/widgets",
    secrets: ["token", "webhookSecret"],
  });
  expect(JSON.stringify(saved)).not.toContain("glpat-browserTestToken");

  const merged = (token: string) =>
    page.request.post(saved.webhookUrl, {
      headers: {
        "Content-Type": "application/json",
        "X-Gitlab-Event": "Merge Request Hook",
        "X-Gitlab-Event-UUID": crypto.randomUUID(),
        "X-Gitlab-Token": token,
      },
      data: JSON.stringify({
        object_kind: "merge_request",
        project: {
          path_with_namespace: "acme/platform/widgets",
          web_url: "https://gitlab.kanvil.invalid/acme/platform/widgets",
        },
        object_attributes: {
          iid: 9,
          url: "https://gitlab.kanvil.invalid/acme/platform/widgets/-/merge_requests/9",
          title: "Ship the platform",
          state: "merged",
          action: "merge",
          draft: false,
          source_branch: `${ticket.key.toLowerCase()}-ship`,
          updated_at: "2030-01-01 10:00:00 UTC",
        },
      }),
    });
  expect((await merged("wrong-secret")).status()).toBe(401);
  expect((await merged("browser-gitlab-secret")).status()).toBe(202);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const links = page.getByRole("region", { name: "Links" });
  await expect(links.getByRole("link", { name: "Ship the platform #9" })).toBeVisible();
  await expect(links.getByText("Merge request · Merged", { exact: true })).toBeVisible();

  // Editing keeps the host and shows the saved server.
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await page.getByRole("button", { name: "Edit acme/platform/widgets" }).click();
  const edit = page.getByRole("dialog", { name: "Edit repository" });
  await expect(edit.getByRole("combobox", { name: "Host" })).toHaveCount(0);
  await expect(edit.getByLabel("Server URL (optional)", { exact: true })).toHaveValue(
    "https://gitlab.kanvil.invalid",
  );
});

test("issue sync previews rules and resumes a conflicting link from the chosen side", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "SYNC", name: "Issue sync" } })
  ).json();
  const label = await (
    await page.request.post(`/api/v1/workspaces/${project.workspaceId}/labels`, {
      data: { name: "synced" },
    })
  ).json();
  const connection = await (
    await page.request.post(`/api/v1/projects/${project.id}/repositories`, {
      data: {
        repository: "acme/sync",
        token: "ghp_browserSyncToken",
        webhookSecret: "sync-secret",
      },
    })
  ).json();
  await page.goto(`/projects/${project.id}/settings?section=integrations`);
  await page.getByRole("button", { name: "Issue sync for acme/sync" }).click();
  const dialog = page.getByRole("dialog", { name: "Issue sync · acme/sync" });
  await dialog.getByRole("checkbox", { name: "Import issues as tickets" }).click();
  await dialog.getByRole("button", { name: "Choose only issues with these labels" }).click();
  await page.getByRole("option", { name: "synced" }).click();
  await dialog.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = dialog.getByRole("definition");
  await expect(preview).toHaveText(["0", "0", "0", "0"]);
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Issue sync applied")).toBeVisible();

  const issue = (title: string, at: string) => ({
    number: 7,
    html_url: "https://github.com/acme/sync/issues/7",
    title,
    body: "Reported on GitHub",
    state: "open",
    labels: [{ name: label.name }],
    updated_at: at,
  });
  const deliver = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify({
      ...payload,
      repository: { full_name: "acme/sync", html_url: "https://github.com/acme/sync" },
    });
    const response = await page.request.post(connection.webhookUrl, {
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": crypto.randomUUID(),
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", "sync-secret").update(body).digest("hex")}`,
      },
      data: body,
    });
    expect(response.status()).toBe(202);
  };
  await deliver({ action: "opened", issue: issue("Imported from GitHub", "2030-01-01T10:00:00Z") });
  const { items } = await (await page.request.get(`/api/v1/projects/${project.id}/tickets`)).json();
  expect(items).toMatchObject([{ title: "Imported from GitHub", labels: ["synced"] }]);
  const [ticket] = items;
  await page.request.patch(`/api/v1/projects/${project.id}/tickets/${ticket.id}`, {
    data: { expectedVersion: ticket.version, changes: { title: "Renamed in Kanvil" } },
  });
  await deliver({ action: "edited", issue: issue("Renamed on GitHub", "2030-01-01T11:00:00Z") });

  await expect(page.getByText("Changed on both sides")).toBeVisible();
  await expect(page.getByText("Needs review", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const review = page.getByRole("dialog", { name: `Review ${ticket.key}` });
  const comparison = review.getByRole("table", { name: "Comparison" });
  await expect(comparison.getByRole("cell", { name: "Renamed in Kanvil" })).toBeVisible();
  await expect(comparison.getByRole("cell", { name: "Renamed on GitHub" })).toBeVisible();
  await review.getByRole("button", { name: "Keep GitHub" }).click();
  await expect(review).toBeHidden();
  await expect(page.getByText("Sync resumed")).toBeVisible();
  await expect(page.getByText("Changed on both sides")).toBeHidden();
  await expect(page.getByText("1 issue syncing")).toBeVisible();
  const current = await (
    await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticket.id}`)
  ).json();
  expect(current.ticket.title).toBe("Renamed on GitHub");
});

test("Inbox pages past 100 entries, filters across workspaces, groups updates, anchors comments, and scopes bulk actions", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  const origin = new URL(page.url()).origin;
  const suffix = crypto.randomUUID().slice(0, 6);
  const spaceA = await (
    await page.request.post("/api/v1/workspaces", {
      data: { name: `Z Inbox Alpha ${suffix}`, slug: `z-inbox-alpha-${suffix}` },
    })
  ).json();
  const spaceB = await (
    await page.request.post("/api/v1/workspaces", {
      data: { name: `Z Inbox Beta ${suffix}`, slug: `z-inbox-beta-${suffix}` },
    })
  ).json();
  const makeProject = async (workspaceId: string, key: string, name: string) =>
    (
      await page.request.post("/api/v1/projects", {
        data: { workspaceId, key, name },
      })
    ).json();
  const projectA1 = await makeProject(
      spaceA.id,
      `IA${suffix.slice(0, 3).toUpperCase()}`,
      "Alpha Core",
    ),
    projectA2 = await makeProject(
      spaceA.id,
      `IB${suffix.slice(0, 3).toUpperCase()}`,
      "Alpha Revoked",
    ),
    projectB1 = await makeProject(spaceB.id, `IC${suffix.slice(0, 3).toUpperCase()}`, "Beta Core");

  // Create a regular account so revoking Project A2 membership immediately hides its Inbox entries.
  const memberEmail = `inbox-e2e-${suffix}@example.test`,
    memberPassword = "Isolated inbox browser password 42!";
  const createdUser = await (
    await page.request.post("/api/auth/admin/create-user", {
      headers: { Origin: origin },
      data: { email: memberEmail, password: memberPassword, name: "Inbox Reviewer", role: "user" },
    })
  ).json();
  const memberId = String(createdUser.user.id);
  for (const project of [projectA1, projectA2, projectB1]) {
    expect(
      (
        await page.request.post(`/api/v1/projects/${project.id}/members`, {
          data: { email: memberEmail, role: "writer" },
        })
      ).ok(),
    ).toBe(true);
  }
  const createTicket = async (projectId: string, title: string) =>
    (await page.request.post(`/api/v1/projects/${projectId}/tickets`, { data: { title } })).json();
  const mentionTicket = await createTicket(projectA1.id, "Older mention behind 105 updates"),
    groupedTicket = await createTicket(projectA1.id, "Grouped discussion ticket"),
    deletedTicket = await createTicket(projectA1.id, "Deleted notice ticket"),
    fillerTicket = await createTicket(projectA1.id, "High volume read updates"),
    revokedTicket = await createTicket(projectA2.id, "Revoked membership ticket"),
    betaTicket = await createTicket(projectB1.id, "Other workspace ticket");

  // Use a separate API context for the member to subscribe, then switch the browser to that member.
  const memberContext = await page.context().browser()!.newContext({ baseURL: origin });
  const memberSignIn = await memberContext.request.post("/api/auth/sign-in/email", {
    headers: { Origin: origin },
    data: { email: memberEmail, password: memberPassword },
  });
  expect(memberSignIn.ok()).toBe(true);
  for (const [project, ticket] of [
    [projectA1, mentionTicket],
    [projectA1, groupedTicket],
    [projectA1, deletedTicket],
    [projectA1, fillerTicket],
    [projectA2, revokedTicket],
    [projectB1, betaTicket],
  ] as const) {
    expect(
      (
        await memberContext.request.post(
          `/api/v1/projects/${project.id}/tickets/${ticket.id}/subscription`,
          { data: { enabled: true } },
        )
      ).ok(),
    ).toBe(true);
  }

  // 1) Oldest unread mention + a comment that gets deleted so fallback is verified.
  const mentionComment = await (
    await page.request.post(
      `/api/v1/projects/${projectA1.id}/tickets/${mentionTicket.id}/comments`,
      {
        data: { body: `[@Inbox Reviewer](mention:${memberId}) check this older thread` },
      },
    )
  ).json();
  const removedComment = await (
    await page.request.post(
      `/api/v1/projects/${projectA1.id}/tickets/${groupedTicket.id}/comments`,
      {
        data: { body: "Temporary note that will be deleted" },
      },
    )
  ).json();
  expect(
    (
      await page.request.delete(`/api/v1/projects/${projectA1.id}/comments/${removedComment.id}`, {
        data: { expectedVersion: removedComment.version },
      })
    ).ok(),
  ).toBe(true);
  const anchoredComment = await (
    await page.request.post(
      `/api/v1/projects/${projectA1.id}/tickets/${groupedTicket.id}/comments`,
      {
        data: { body: "Second surviving comment for direct anchor" },
      },
    )
  ).json();

  // 2) Ticket deletion notice, revoked-project notice, and Workspace B notice.
  expect(
    (
      await page.request.delete(`/api/v1/projects/${projectA1.id}/tickets/${deletedTicket.id}`, {
        data: { expectedVersion: deletedTicket.version },
      })
    ).ok(),
  ).toBe(true);
  await page.request.post(`/api/v1/projects/${projectA2.id}/tickets/${revokedTicket.id}/comments`, {
    data: { body: "Activity in soon-to-be-revoked project" },
  });
  await page.request.post(`/api/v1/projects/${projectB1.id}/tickets/${betaTicket.id}/comments`, {
    data: { body: "Unread in Workspace Beta" },
  });

  // 3) 105 newer comments on fillerTicket, then mark fillerTicket's notifications read so the older
  //    unread mention sits behind >100 newer read entries.
  for (let batch = 0; batch < 105; batch += 15) {
    await Promise.all(
      Array.from({ length: Math.min(15, 105 - batch) }, (_, idx) =>
        page.request.post(`/api/v1/projects/${projectA1.id}/tickets/${fillerTicket.id}/comments`, {
          data: { body: `Bulk filler update ${batch + idx + 1}` },
        }),
      ),
    );
  }
  const fillerPage = await (
    await memberContext.request.get(
      `/api/v1/notifications?workspaceId=${spaceA.id}&projectId=${projectA1.id}&category=comment&limit=100`,
    )
  ).json();
  // Mark only the 105 fillerTicket notifications read via single-ticket paging or API so the
  // older mention, grouped comments, deleted ticket, and A2 remain unread.
  const fillerIds: string[] = [];
  let cursor: string | null = null;
  do {
    const res = await (
      await memberContext.request.get(
        `/api/v1/notifications?workspaceId=${spaceA.id}&projectId=${projectA1.id}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      )
    ).json();
    for (const item of res.items)
      if (item.event.ticketId === fillerTicket.id) fillerIds.push(item.id);
    cursor = res.nextCursor;
  } while (cursor);
  expect(fillerIds).toHaveLength(105);
  for (let i = 0; i < fillerIds.length; i += 100) {
    await memberContext.request.post("/api/v1/notifications/read", {
      data: { ids: fillerIds.slice(i, i + 100), read: true },
    });
  }
  expect(fillerPage.counts.all).toBeGreaterThan(105);

  // Open a browser page as the member in Workspace Alpha.
  const memberPage = await memberContext.newPage();
  const memberErrors: string[] = [];
  memberPage.on("pageerror", (error) => memberErrors.push(error.message));
  try {
    // Visit a project in Space A so the active workspace is Space A.
    await memberPage.goto(`/projects/${projectA1.id}`);
    // Sidebar badge shows exact unread count in Space A (6: mention + 3 grouped + deleted + A2),
    // excluding Space B.
    const inboxBadge = memberPage.locator('[data-slot="sidebar-menu-badge"][aria-label*="unread"]');
    await expect(inboxBadge).toHaveText("6");

    // Mentions view finds the older unread mention behind 105 newer entries immediately.
    await memberPage.goto("/inbox?view=mentions");
    await expect(
      memberPage.getByRole("button", { name: new RegExp(mentionTicket.title) }),
    ).toBeVisible();

    // Filter popover filters by project & category in the URL and shows removable chips.
    await memberPage.getByRole("button", { name: "Filters", exact: true }).click();
    await memberPage.getByRole("combobox", { name: "Project", exact: true }).click();
    await memberPage.getByRole("option", { name: "Alpha Core", exact: true }).click();
    await expect(memberPage).toHaveURL(new RegExp(`projectId=${projectA1.id}`));
    await memberPage.keyboard.press("Escape");
    await expect(memberPage.getByRole("button", { name: /Project: Alpha Core/ })).toBeVisible();
    await memberPage.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(memberPage).not.toHaveURL(/projectId=/);

    // Unread view groups repeated updates for groupedTicket and targets individual comments.
    await memberPage.getByRole("tab", { name: /^Unread/ }).click();
    const groupedRow = memberPage
      .locator("[data-ticket-group]")
      .filter({ hasText: groupedTicket.key });
    await expect(groupedRow).toHaveCount(1);
    const expandButton = groupedRow.getByRole("button", { name: "Show 3 updates", exact: true });
    await expect(expandButton).toHaveAttribute("aria-expanded", "false");
    await expandButton.click();
    await expect(
      groupedRow.getByRole("button", { name: "Hide 3 updates", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
    const childRows = groupedRow.locator("[data-group-child]");
    await expect(childRows).toHaveCount(3);

    // Opening the surviving comment event anchors and highlights that exact comment.
    await childRows.nth(0).locator("[data-open]").click();
    const sheet = memberPage.getByRole("dialog", { name: groupedTicket.title, exact: true });
    await expect(sheet).toBeVisible();
    await expect(memberPage).toHaveURL(new RegExp(`#comment-${anchoredComment.id}$`));
    await expect(sheet.locator(`#comment-${anchoredComment.id}`)).toHaveAttribute(
      "data-linked",
      "true",
    );
    await memberPage.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(childRows.nth(0).locator("[data-open]")).toBeFocused();

    // Opening the deleted comment's creation event falls back gracefully with a status notice.
    await childRows.nth(2).locator("[data-open]").click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("status")).toHaveText("That comment was removed.");
    await memberPage.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // Deleted ticket entry is visible in Unread without crashing.
    await expect(memberPage.getByText(deletedTicket.title)).toBeVisible();

    // All notifications view paginates cleanly past 50 items with Load more.
    await memberPage.getByRole("tab", { name: "All notifications", exact: true }).click();
    await expect(memberPage.getByText(/Showing 50 of 111/)).toBeVisible();
    await memberPage.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(memberPage.getByText(/Showing 100 of 111/)).toBeVisible();

    // Revoking membership in Project A2 removes its notification and updates counts.
    expect(
      (
        await page.request.post(`/api/v1/projects/${projectA2.id}/members`, {
          data: { email: memberEmail, role: null },
        })
      ).ok(),
    ).toBe(true);
    await memberPage.reload();
    await expect(memberPage.getByText(revokedTicket.title)).toHaveCount(0);
    await expect(inboxBadge).toHaveText("3");

    // Hold Mark all read, post a concurrent arrival while it is in flight, then release:
    // pre-cutoff entries (including the older mention behind 105 updates) are marked read,
    // while the concurrent arrival remains unread.
    const releaseRead = await holdRequests(memberPage, "**/api/v1/notifications/read");
    const readSent = memberPage.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/notifications/read",
    );
    await memberPage.getByRole("tab", { name: /^Unread/ }).click();
    await memberPage.getByRole("button", { name: "Mark all read", exact: true }).click();
    await readSent;
    await page.request.post(
      `/api/v1/projects/${projectA1.id}/tickets/${mentionTicket.id}/comments`,
      { data: { body: `[@Inbox Reviewer](mention:${memberId}) concurrent arrival after cutoff` } },
    );
    releaseRead();
    await expect(inboxBadge).toHaveText("1");
    await expect(
      memberPage.getByRole("button", { name: new RegExp(mentionTicket.title) }),
    ).toBeVisible();
    // The older mention comment is now read; only the concurrent arrival is unread.
    const remainingUnread = await (
      await memberContext.request.get(
        `/api/v1/notifications?workspaceId=${spaceA.id}&unread=true&limit=10`,
      )
    ).json();
    expect(remainingUnread.items).toHaveLength(1);
    expect(remainingUnread.items[0].event.data.commentId).not.toBe(mentionComment.id);

    // Clear read dismisses all >100 pre-cutoff read entries in Space A while leaving the
    // concurrent arrival and Workspace Beta untouched.
    await memberPage.getByRole("button", { name: "Clear read", exact: true }).click();
    await expect(memberPage.getByText(/Cleared 110 read notifications/)).toBeVisible();
    const spaceBAfter = await (
      await memberContext.request.get(`/api/v1/notifications?workspaceId=${spaceB.id}&limit=10`)
    ).json();
    expect(spaceBAfter.counts).toMatchObject({ all: 1, unread: 1, read: 0 });
    expect(memberErrors).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await memberContext.close();
  }
});

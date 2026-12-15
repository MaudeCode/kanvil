import { expect, test } from "./test.ts";
import { signIn } from "./auth.ts";
import { holdRequests, signOut } from "./controls.ts";
test("sidebar resizing and contextual ticket and project actions work", async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);
  await expect(page.locator('.workspace-header > [data-slot="separator"]')).toHaveCount(0);
  for (const collapsed of [false, true]) {
    if (collapsed) await page.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
    await expect(page.locator('[data-slot="sidebar-container"]')).toHaveCSS(
      "width",
      collapsed ? "66px" : "256px",
    );
    const resizeRail = page.locator('[data-slot="sidebar-rail"]');
    await expect
      .poll(() =>
        resizeRail.evaluate((rail) => {
          const bounds = rail.getBoundingClientRect(),
            header = document.querySelector(".workspace-header");
          if (!header) return false;
          return (
            document.elementFromPoint(
              bounds.x + bounds.width / 2,
              header.getBoundingClientRect().y + 24,
            ) === rail
          );
        }),
      )
      .toBe(true);
  }
  await page.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
  const suffix = crypto.randomUUID().slice(0, 4).toUpperCase();
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: `MENU${suffix}`, name: `Context menu fixture ${suffix}` },
    })
  ).json();
  const ticket = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: {
        title: "Contextual ticket actions",
        status: "todo",
        description: "Keep **Markdown**",
        acceptanceCriteria: "- [ ] Copied",
      },
    })
  ).json();
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByRole("heading", { name: project.name, exact: true })).toBeVisible();
  const rail = page.getByRole("separator", { name: "Resize sidebar", exact: true });
  await expect(rail).toBeVisible();
  const box = await rail.boundingBox();
  if (!box) throw new Error("Sidebar rail is missing");
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect(rail).toHaveAttribute("aria-valuenow", "376");
  await page.reload();
  await expect(rail).toHaveAttribute("aria-valuenow", "376");
  await rail.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(rail).toHaveAttribute("aria-valuenow", "360");
  await expect(page.getByRole("link", { name: ticket.title, exact: true })).toBeVisible();
  await rail.dblclick();
  await expect(rail).toHaveAttribute("aria-valuenow", "256");
  await page
    .getByRole("navigation", { name: "Workspace", exact: true })
    .getByRole("link", { name: project.name, exact: true })
    .click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Project settings", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  const link = () => page.getByRole("link", { name: "Contextual ticket actions", exact: true });
  const ticketPath = `/api/v1/projects/${project.id}/tickets/${ticket.id}`;
  const allowDetails = await holdRequests(page, `**${ticketPath}`);
  await link().click({ button: "right" });
  const markdown = page.getByRole("menuitem", { name: "Copy as Markdown", exact: true });
  const edit = page.getByRole("menuitem", { name: "Edit ticket", exact: true });
  try {
    await expect(markdown).toBeDisabled();
    await expect(edit).toBeDisabled();
    await expect(page.getByRole("menuitem", { name: "Copy title", exact: true })).toBeEnabled();
  } finally {
    allowDetails();
  }
  await expect(markdown).toBeEnabled();
  await expect(edit).toBeEnabled();
  await page.unroute(`**${ticketPath}`);
  await page.getByRole("menuitem", { name: "Status", exact: true }).hover();
  await page.getByRole("menuitemradio", { name: "In progress", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: "Contextual ticket actions" }).first(),
  ).toContainText("In progress");
  const stored = async () =>
    (await (await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticket.id}`)).json())
      .ticket;
  await link().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Difficulty", exact: true }).hover();
  await page.getByRole("menuitemradio", { name: "Medium", exact: true }).click();
  await expect.poll(async () => (await stored()).difficulty).toBe("med");
  await link().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Due date", exact: true }).hover();
  await page.getByRole("button", { name: /^Today/ }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect.poll(async () => (await stored()).dueAt).not.toBeNull();
  await link().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Due date", exact: true }).hover();
  await page.getByRole("button", { name: "Clear due date", exact: true }).click();
  await expect.poll(async () => (await stored()).dueAt).toBeNull();
  await link().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy key and title", exact: true }).click();
  await expect(page.getByText("Ticket copied", { exact: true })).toBeVisible();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const copied = async (item: string, expected: string) => {
    await link().click({ button: "right" });
    await page.getByRole("menuitem", { name: item, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  };
  await copied("Copy title", "Contextual ticket actions");
  await copied(
    "Copy as Markdown",
    `# ${ticket.key}: Contextual ticket actions\n\n## Description\n\nKeep **Markdown**\n\n## Acceptance criteria\n\n- [ ] Copied\n`,
  );
  await copied("Copy branch name", `${ticket.key}-contextual-ticket-actions`);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  await page.getByRole("button", { name: "Ticket actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy branch name", exact: true }).click();
  await expect(page.getByText("Branch name copied", { exact: true })).toBeVisible();
  await page.goto(`/projects/${project.id}`);
  await link().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit ticket", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Edited from the context menu");
  await page.getByRole("button", { name: "Save ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await stored()).toMatchObject({
    description: ticket.description,
    acceptanceCriteria: ticket.acceptanceCriteria,
  });
  const edited = page.getByRole("link", { name: "Edited from the context menu", exact: true });
  // The menu's earlier ticket read is still cached; copies must use the refreshed row.
  // Its fresh read is held until the copy is checked, so the copy cannot wait for it.
  const release = await holdRequests(page, `**${ticketPath}`);
  await edited.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy title", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("Edited from the context menu");
  release();
  await page.unroute(`**${ticketPath}`);
  await edited.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Duplicate ticket", exact: true }).click();
  await expect(page.getByText(`Created ${project.key}-2`, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Edited from the context menu (copy)", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await edited.click({ button: "right" });
  await page.screenshot({ path: "test-results/ticket-context-menu.png", fullPage: true });
  await page.getByRole("menuitem", { name: "Delete ticket", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(edited).toBeVisible();
  await edited.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete ticket", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete ticket", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(edited).toHaveCount(0);
  expect(
    (await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticket.id}`)).status(),
  ).toBe(404);
  expect(errors).toEqual([]);
});

test("preserves reply drafts across preview switches, reload, and held submissions, opens latest unread, and quotes comments", async ({
  page,
  context,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "DRAFTUI", name: "Reply draft fixture" },
    })
  ).json();
  const first = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "First discussion ticket", status: "todo" },
    })
  ).json();
  const second = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Second discussion ticket", status: "todo" },
    })
  ).json();
  const key = await (
    await page.request.post("/api/v1/credentials", {
      data: { name: "Unread fixture agent", projectIds: [project.id], scopes: ["read", "write"] },
    })
  ).json();
  const agentHeaders = { Authorization: `Bearer ${key.key}` };

  // Post 54 agent comments in batches, then a 55th sequentially so it is strictly the latest unread.
  for (let start = 0; start < 54; start += 18) {
    await Promise.all(
      Array.from({ length: 18 }, (_, offset) =>
        page.request.post(`/api/v1/projects/${project.id}/tickets/${first.id}/comments`, {
          headers: agentHeaders,
          data: { body: `Agent update ${start + offset + 1}` },
        }),
      ),
    );
  }
  const latestFirstComment = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets/${first.id}/comments`, {
      headers: agentHeaders,
      data: { body: "Agent update 55" },
    })
  ).json();

  // Post an agent comment on `second`, then a newer non-comment status update so the Inbox group's
  // primary event has no explicit comment anchor.
  const secondComment = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets/${second.id}/comments`, {
      headers: agentHeaders,
      data: { body: "Needs review before merge" },
    })
  ).json();
  await page.request.patch(`/api/v1/projects/${project.id}/tickets/${second.id}`, {
    headers: agentHeaders,
    data: { expectedVersion: second.version, changes: { status: "in_progress" } },
  });

  // Ticket list reports unread counts without per-ticket comment requests.
  const listCommentReads: string[] = [];
  const onRequest = (request: { method: () => string; url: () => string }) => {
    if (request.method() === "GET" && new URL(request.url()).pathname.endsWith("/comments"))
      listCommentReads.push(request.url());
  };
  page.on("request", onRequest);
  await page.goto(`/projects/${project.id}`);
  const firstRow = page.locator(`.ticket-row[data-id="${first.id}"]`);
  await expect(firstRow.locator('[data-slot="ticket-unread"]')).toHaveText("55");
  expect(listCommentReads).toHaveLength(0);
  page.off("request", onRequest);

  // Opening `first` without an anchor jumps straight to the latest unread comment and clears row unread count.
  await page.getByRole("link", { name: first.title, exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: first.title, exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(`#comment-${latestFirstComment.id}`)).toHaveAttribute(
    "data-linked",
    "true",
  );
  await expect(firstRow.locator('[data-slot="ticket-unread"]')).toHaveCount(0);

  // Reply drafts stay separate per ticket across preview switches, reload, and another browser tab.
  const composer = sheet.getByRole("textbox", { name: "Comment", exact: true });
  await composer.fill("Draft for first ticket");
  await sheet.getByRole("button", { name: "Next ticket", exact: true }).click();
  const secondSheet = page.getByRole("dialog", { name: second.title, exact: true });
  await expect(secondSheet).toBeVisible();
  await secondSheet.getByRole("textbox", { name: "Comment", exact: true }).fill("Draft for second");
  await secondSheet.getByRole("button", { name: "Previous ticket", exact: true }).click();
  await expect(sheet).toBeVisible();
  await expect(composer).toHaveValue("Draft for first ticket");

  await page.reload();
  await expect(sheet).toBeVisible();
  await expect(composer).toHaveValue("Draft for first ticket");

  // Cross-tab draft sync via storage event.
  const secondTab = await context.newPage();
  await secondTab.goto(`/projects/${project.id}/tickets/${first.id}`);
  const tabComposer = secondTab.getByRole("textbox", { name: "Comment", exact: true });
  await expect(tabComposer).toHaveValue("Draft for first ticket");
  await tabComposer.fill("Synced from second tab");
  await expect(composer).toHaveValue("Synced from second tab");
  await secondTab.close();

  // Accessible quote-and-reply preserves existing draft, keeps focus, mentions, and inline uploads.
  const quotedArticle = sheet.locator("article[id^=comment-]").first();
  const quotedText = (await quotedArticle.locator(".markdown").innerText()).trim();
  await quotedArticle.getByRole("button", { name: "Quote and reply", exact: true }).click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(`Synced from second tab\n\n> ${quotedText}\n\n`);
  await composer.pressSequentially("@Test");
  await page.getByRole("option", { name: /Test Owner/ }).click();
  await expect(composer).toHaveValue(/\[@Test Owner\]\(mention:/);
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
    "base64",
  );
  await sheet
    .getByLabel("Insert file into Comment", { exact: true })
    .setInputFiles({ name: "quote-proof.png", mimeType: "image/png", buffer: pixel });
  await expect(composer).toHaveValue(/quote-proof\.png/);

  // Held submission preserves edits typed while submitting; failed submission keeps draft; clean retry clears it.
  const commentsPath = `/api/v1/projects/${project.id}/tickets/${first.id}/comments`;
  const release = await holdRequests(
    page,
    (url) => url.pathname === commentsPath,
    (request) => request.method() === "POST",
  );
  const postedRequest = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === commentsPath,
  );
  await sheet.getByRole("button", { name: "Comment", exact: true }).click();
  await postedRequest;
  await composer.fill("Follow-up typed during submission");
  release();
  await expect(
    sheet.locator("article[id^=comment-]").filter({ hasText: "Synced from second tab" }),
  ).toBeVisible();
  await expect(composer).toHaveValue("Follow-up typed during submission");

  await page.route(`**${commentsPath}`, (route) =>
    route.request().method() === "POST" ? route.abort("failed") : route.continue(),
  );
  await sheet.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(sheet.getByRole("alert")).toBeVisible();
  await expect(composer).toHaveValue("Follow-up typed during submission");
  await page.unroute(`**${commentsPath}`);
  await sheet.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(
    sheet.locator("article[id^=comment-]").filter({ hasText: "Follow-up typed during submission" }),
  ).toBeVisible();
  await expect(composer).toHaveValue("");

  // Opening an Inbox group whose primary event is a non-comment update resolves unread discussion
  // before marking the Inbox entries read and opens at the unread comment.
  const freshSecondComment = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets/${second.id}/comments`, {
      headers: agentHeaders,
      data: { body: "Latest unread note from Inbox test" },
    })
  ).json();
  const secondCurrent = (
    await (await page.request.get(`/api/v1/projects/${project.id}/tickets/${second.id}`)).json()
  ).ticket;
  await page.request.patch(`/api/v1/projects/${project.id}/tickets/${second.id}`, {
    headers: agentHeaders,
    data: { expectedVersion: secondCurrent.version, changes: { priority: "high" } },
  });
  await page.goto("/inbox");
  const inboxGroup = page.locator("[data-ticket-group]").filter({ hasText: second.key }).first();
  await expect(inboxGroup).toBeVisible();
  await inboxGroup.locator("[data-open]").first().click();
  const inboxSheet = page.getByRole("dialog", { name: second.title, exact: true });
  await expect(inboxSheet).toBeVisible();
  await expect(inboxSheet.locator(`#comment-${freshSecondComment.id}`)).toHaveAttribute(
    "data-linked",
    "true",
  );
  await expect(inboxSheet.locator(`#comment-${secondComment.id}`)).toBeVisible();

  // Sign-out clears private reply drafts from browser storage.
  await inboxSheet.getByRole("textbox", { name: "Comment", exact: true }).fill("Clear on sign-out");
  await page.request.delete(`/api/v1/credentials/${key.id}`);
  await page.keyboard.press("Escape");
  await signOut(page);
  const remainingReplyDrafts = await page.evaluate(() =>
    Object.keys(localStorage).filter((storageKey) => storageKey.includes(":reply:")),
  );
  expect(remainingReplyDrafts).toEqual([]);
});

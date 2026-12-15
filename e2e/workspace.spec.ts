import {
  accountMenu,
  expectTicketCount,
  privateCache,
  ticketRows,
  choose,
  signOut,
  setProperty,
  addAcceptanceCriteria,
  chooseTicketView,
  openSaveView,
  searchTickets,
  settingsLink,
  appearance,
} from "./controls.ts";
import { expect, test } from "./test.ts";

import { signIn } from "./auth.ts";
const title =
  "Preserve complete ticket titles across the agent workspace, even when the title contains enough detail to wrap onto several readable lines";
test("parent, child, and relationship links show ticket titles", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "CTX", name: "Ticket context" } })
  ).json();
  const create = async (ticketTitle: string, parentId?: string) =>
    (
      await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
        data: { title: ticketTitle, ...(parentId ? { parentId } : {}) },
      })
    ).json();
  const parent = await create("Parent requirements"),
    child = await create(
      "Child requirements remain fully readable when navigating through the entire project hierarchy",
      parent.id,
    ),
    peer = await create("Related implementation with its complete title");
  expect(
    (
      await page.request.post(`/api/v1/projects/${project.id}/tickets/${parent.id}/relations`, {
        data: { targetId: peer.id, type: "related" },
      })
    ).ok(),
  ).toBe(true);
  await page.goto(`/projects/${project.id}/tickets/${parent.id}`);
  await expect(page.getByRole("heading", { name: /Child tickets/ })).toBeVisible();
  await expect(
    page.getByRole("link", { name: `${peer.key} · ${peer.title}`, exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: `${child.key} · ${child.title}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: child.title, exact: true })).toBeVisible();
  await page.getByRole("link", { name: `${parent.key} · ${parent.title}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: parent.title, exact: true })).toBeVisible();
});
test("child and related ticket properties change in place", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "INLINE", name: "Inline links" } })
  ).json();
  const create = async (ticketTitle: string, parentId?: string) =>
    (
      await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
        data: { title: ticketTitle, ...(parentId ? { parentId } : {}) },
      })
    ).json();
  const read = async (ticketId: string) =>
    (await (await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticketId}`)).json())
      .ticket;
  const parent = await create("Inline parent"),
    child = await create("Inline child", parent.id),
    peer = await create("Inline peer");
  await page.request.post(`/api/v1/projects/${project.id}/tickets/${parent.id}/relations`, {
    data: { targetId: peer.id, type: "related" },
  });
  await page.goto(`/projects/${project.id}/tickets/${parent.id}`);
  const count = page.getByRole("heading", { name: /Child tickets/ });
  await expect(count).toHaveText("Child tickets 0/1");
  await expect(page.getByText(`${child.key} is unfinished`, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: `Status of ${child.key}`, exact: true }),
  ).toBeVisible();

  // A rejected write settles back to the server state instead of leaving a false completed count.
  await page.route(`**/api/v1/projects/${project.id}/tickets/${child.id}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 409,
          json: {
            error: {
              code: "version_conflict",
              message: "The ticket changed; reload before saving",
            },
          },
        })
      : route.fallback(),
  );
  await setProperty(page, `Status of ${child.key}`, "Done");
  await expect(page.getByText("The ticket changed; reload before saving")).toBeVisible();
  await expect(count).toHaveText("Child tickets 0/1");
  await page.unroute(`**/api/v1/projects/${project.id}/tickets/${child.id}`);

  await setProperty(page, `Status of ${child.key}`, "Done");
  await expect(count).toHaveText("Child tickets 1/1");
  await expect(page.getByText(`${child.key} is unfinished`, { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await read(child.id)).status).toBe("done");

  await page.getByRole("combobox", { name: `Assignee of ${peer.key}`, exact: true }).click();
  await page.getByRole("option", { name: /Test Owner/ }).click();
  await expect.poll(async () => (await read(peer.id)).assigneeId).toBeTruthy();
  await setProperty(page, `Status of ${peer.key}`, "In progress");
  await expect.poll(async () => (await read(peer.id)).status).toBe("in_progress");
  await expect(page.getByRole("heading", { name: parent.title, exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Remove related relationship", exact: true }).click();
  await expect(page.getByRole("link", { name: `${peer.key} · ${peer.title}` })).toHaveCount(0);
  await page.getByRole("link", { name: `${child.key} · ${child.title}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: child.title, exact: true })).toBeVisible();
});
test("owner setup, tickets, discussion, attachments, credentials, and realtime conflicts", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  await page.getByRole("button", { name: "New project", exact: true }).last().click();
  await page.getByLabel("Project name").fill("Kanvil development");
  await page.getByLabel("Ticket prefix").fill("KAN");
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Kanvil development", exact: true }),
  ).toBeVisible();
  const projectId = new URL(page.url()).pathname.split("/")[2];
  expect(projectId).toBeTruthy();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page
    .getByLabel("Description", { exact: true })
    .fill("## Context\nKeep the complete title readable.");
  await addAcceptanceCriteria(page, "- [ ] Titles wrap\n- [ ] Changes appear live");
  await page
    .getByRole("group", { name: "Description editor", exact: true })
    .getByRole("tab", { name: "Preview", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Context", exact: true })).toBeVisible();
  await page
    .getByRole("group", { name: "Description editor", exact: true })
    .getByRole("tab", { name: "Write", exact: true })
    .click();
  await expect(page.getByLabel("Description", { exact: true })).toHaveValue(
    "## Context\nKeep the complete title readable.",
  );
  await choose(page, "Difficulty", "Medium");
  await page.getByRole("button", { name: "Edit labels", exact: true }).click();
  await page.getByLabel("Labels", { exact: true }).fill("web, agents");
  await page.getByLabel("Labels", { exact: true }).press("Enter");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Ready for agents", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ready for agents", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Create ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const link = page.getByRole("link", { name: title, exact: true });
  await expect(link).toBeVisible();
  const layout = await link.evaluate((element) => ({
    lines:
      element.getBoundingClientRect().height /
      Number.parseFloat(getComputedStyle(element).lineHeight),
    overflow: getComputedStyle(element).textOverflow,
  }));
  expect(layout.lines).toBeGreaterThan(1);
  expect(layout.overflow).not.toBe("ellipsis");
  await page.screenshot({ path: "test-results/tickets-desktop.png", fullPage: true });
  await link.click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(page.getByText("Ready to claim", { exact: true })).toBeVisible();
  const ticketId = new URL(page.url()).pathname.split("/")[4];
  await page.getByLabel("Comment", { exact: true }).fill("Verified through the browser.");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(page.getByText("Verified through the browser.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit comment", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Edit comment", exact: true })
    .fill("My unsaved comment draft");
  const comments = await (
    await page.request.get(`/api/v1/projects/${projectId}/tickets/${ticketId}/comments`)
  ).json();
  const comment = comments.items[0];
  const remoteComment = await page.request.patch(
    `/api/v1/projects/${projectId}/comments/${comment.id}`,
    { data: { expectedVersion: comment.version, body: "Changed in another session" } },
  );
  expect(remoteComment.status()).toBe(200);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("comment changed");
  await expect(page.getByRole("textbox", { name: "Edit comment", exact: true })).toHaveValue(
    "My unsaved comment draft",
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Changed in another session", { exact: true })).toBeVisible();
  await page.getByLabel("File (up to 10 MB)").setInputFiles({
    name: "proof.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("attachment proof"),
  });
  await expect(page.getByRole("link", { name: "proof.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Remove attachment", exact: true }).click();
  await expect(
    page.getByRole("alertdialog", { name: "Remove attachment", exact: true }),
  ).toBeVisible();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "proof.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit ticket", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Local unsaved draft");
  const read = await page.request.get(`/api/v1/projects/${projectId}/tickets/${ticketId}`);
  const current = await read.json();
  expect(current.ticket.title).toBe(title);
  const update = await page.request.patch(`/api/v1/projects/${projectId}/tickets/${ticketId}`, {
    data: {
      expectedVersion: current.ticket.version,
      changes: { title: "Changed by another agent" },
    },
  });
  expect(update.status()).toBe(200);
  await expect(page.getByText("This ticket changed.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Local unsaved draft");
  await expect(page.getByRole("button", { name: "Save ticket", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Discard draft and reload", exact: true }).click();
  await page
    .getByRole("alertdialog", { name: "Discard draft and reload", exact: true })
    .getByRole("button", { name: "Discard draft and reload", exact: true })
    .click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Changed by another agent");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  for (let index = 0; index < 54; index++) {
    const response = await page.request.post(`/api/v1/projects/${projectId}/tickets`, {
      data: {
        title: `Browser ticket ${index}: verify pagination and readable multi-line ticket rows`,
      },
    });
    expect(response.status()).toBe(200);
  }
  await page.goto(`/projects/${projectId}`);
  await expectTicketCount(page, 55);
  await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
  await page.screenshot({ path: "test-results/tickets-desktop.png", fullPage: true });
  await searchTickets(page, "Changed by another agent");
  await expect(ticketRows(page)).toHaveCount(1);
  await page.getByRole("checkbox", { name: "Select KAN-1", exact: true }).check();
  await setProperty(
    page.getByRole("region", { name: "Selected tickets", exact: true }),
    "Status",
    "In review",
  );
  await expect(ticketRows(page).first()).toContainText("In review");
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Agent edits");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByText("View saved", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ticket views", exact: true })).toContainText(
    "Agent edits",
  );
  await chooseTicketView(page, "All tickets");
  await expectTicketCount(page, 55);
  await expect(
    page.getByRole("rowgroup", { name: "In review tickets", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse To do tickets", exact: true }).click();
  await expect(ticketRows(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Expand To do tickets", exact: true }).click();
  await expectTicketCount(page, 55);
  await chooseTicketView(page, "Agent edits");
  await expect(ticketRows(page)).toHaveCount(1);
  await accountMenu(page);
  await page.getByRole("menuitem", { name: "User settings", exact: true }).click();
  await settingsLink(page, "Notifications").click();
  const inboxPreference = page.getByRole("switch", {
    name: "Subscribed ticket updates in Inbox",
    exact: true,
  });
  await expect(inboxPreference).toBeChecked();
  await inboxPreference.click();
  await expect(inboxPreference).not.toBeChecked();
  await page.reload();
  await settingsLink(page, "Notifications").click();
  await expect(inboxPreference).not.toBeChecked();
  await inboxPreference.click();
  await expect(inboxPreference).toBeChecked();
  await settingsLink(page, "API keys").click();
  await page.getByRole("button", { name: "Create API key", exact: true }).click();
  await page.getByLabel("Key name").fill("Read-only agent");
  await page.getByRole("checkbox", { name: "Kanvil development", exact: true }).check();
  await page.getByRole("button", { name: "Create API key", exact: true }).click();
  const key = await page.getByLabel("New API key", { exact: true }).inputValue();
  expect(key).toMatch(/^kv_/);
  const apiRead = await page.request.get(`/api/v1/projects/${projectId}/tickets`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(apiRead.status()).toBe(200);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page
    .getByRole("row")
    .filter({ hasText: "Read-only agent" })
    .getByRole("button", { name: "Revoke API key", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Revoke API key", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  const revoked = await page.request.get(`/api/v1/projects/${projectId}/tickets`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(revoked.status()).toBe(401);
  await page.goto(`/projects/${projectId}/tickets/${ticketId}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("heading", { name: "Changed by another agent", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: "test-results/ticket-mobile-web.png", fullPage: true });
  await signOut(page);
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  expect(await privateCache(page)).toBe("[]");
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).some(
        (storageKey) => storageKey.includes(":cache") || storageKey.includes(":draft:"),
      ),
    ),
  ).toBe(false);
  expect(errors).toEqual([]);
});

test("writers can open expired claim recovery without administrator access", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const origin = new URL(page.url()).origin;
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "RECOVER", name: "Claim recovery" },
    })
  ).json();
  const email = "claim-writer@example.test",
    password = "Claim writer browser password 234!";
  expect(
    (
      await page.request.post("/api/auth/admin/create-user", {
        headers: { Origin: origin },
        data: { email, password, name: "Claim writer", role: "user" },
      })
    ).ok(),
  ).toBe(true);
  const membership = (role: string) =>
    page.request.post(`/api/v1/projects/${project.id}/members`, { data: { email, role } });
  expect((await membership("writer")).ok()).toBe(true);
  const ticket = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: {
        title: "Recover stalled ownership",
        description: "A stopped worker must not require an administrator.",
        acceptanceCriteria: "Authorized writers can explicitly recover expired claims.",
        difficulty: "med",
        automationReady: true,
      },
    })
  ).json();
  expect(
    (
      await page.request.post(`/api/v1/projects/${project.id}/tickets/${ticket.id}/claim`, {
        data: { workerId: "stopped-worker", expectedVersion: 1 },
      })
    ).ok(),
  ).toBe(true);
  const context = await browser.newContext({ baseURL: origin });
  const writer = await context.newPage();
  try {
    expect(
      (
        await writer.request.post("/api/auth/sign-in/email", {
          headers: { Origin: origin },
          data: { email, password },
        })
      ).ok(),
    ).toBe(true);
    let expired = true;
    // The domain suite proves expiry and recovery against PostgreSQL; this case proves the role-gated DOM.
    await writer.route(`**/api/v1/projects/${project.id}/tickets/${ticket.id}`, async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      if (expired) {
        body.claim.expiresAt = "2020-01-01T00:00:00.000Z";
        body.canReleaseClaim = false;
        body.readiness = {
          ready: false,
          reasons: [
            {
              code: "claim_recovery_required",
              message: "Confirm the previous worker stopped before recovering ownership",
            },
          ],
        };
      }
      await route.fulfill({ response, json: body });
    });
    const reloadTicket = async () => {
      const [response] = await Promise.all([
        writer.waitForResponse(
          (result) =>
            result.url().endsWith(`/projects/${project.id}/tickets/${ticket.id}`) &&
            result.request().method() === "GET" &&
            result.ok(),
        ),
        writer.reload(),
      ]);
      expect(await response.finished()).toBeNull();
      await expect(writer.getByRole("heading", { name: ticket.title, exact: true })).toBeVisible();
    };
    await writer.goto(`/projects/${project.id}/tickets/${ticket.id}`);
    const recover = writer.getByRole("button", { name: "Recover expired claim", exact: true });
    await expect(recover).toBeVisible();
    for (const mode of ["Light", "Dark"] as const) {
      await appearance(writer, mode);
      for (const width of [1440, 390]) {
        await writer.setViewportSize({ width, height: 1000 });
        await recover.click();
        const dialog = writer.getByRole("dialog", { name: "Recover expired claim" });
        await expect(
          dialog.getByText("Confirm the worker has stopped first.", { exact: true }),
        ).toBeVisible();
        await dialog
          .getByLabel("Recovery reason", { exact: true })
          .fill("Confirmed the old worker process has stopped");
        await dialog
          .getByRole("checkbox", { name: "I have confirmed the worker has stopped" })
          .check();
        await expect(
          dialog.getByRole("button", { name: "Recover ownership", exact: true }),
        ).toBeEnabled();
        await writer.screenshot({
          path: `test-results/claim-recovery-${mode.toLowerCase()}-${width}.png`,
          fullPage: false,
          animations: "disabled",
        });
        await writer.keyboard.press("Escape");
      }
    }
    expired = false;
    await reloadTicket();
    await expect(recover).toHaveCount(0);
    expired = true;
    expect((await membership("reader")).ok()).toBe(true);
    await reloadTicket();
    await expect(writer.getByRole("button", { name: "Edit ticket", exact: true })).toBeDisabled();
    await expect(recover).toHaveCount(0);
  } finally {
    await writer.unrouteAll({ behavior: "wait" });
    await context.close();
  }
});

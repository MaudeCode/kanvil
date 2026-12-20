import { type Locator } from "@playwright/test";
import { expect, test } from "./test.ts";
import { signIn, useEmailLogin } from "./auth.ts";
import {
  choose,
  expectTicketCount,
  chooseTicketView,
  holdRequests,
  expectMotion,
  openSaveView,
  openSearch,
  recordMotion,
  setProperty,
  sheetMotion,
  ticketRows,
  toggleDisplay,
} from "./controls.ts";
import {
  operations,
  parseOutput,
  priorities,
  priorityLabels,
  snapshotSchema,
} from "../packages/contracts/src/index.ts";

async function expectFullWidth(table: Locator) {
  expect(
    await table.evaluate((node) => {
      const content = node.closest<HTMLElement>(".content")!;
      const style = getComputedStyle(content);
      const available =
        content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return Math.abs(node.getBoundingClientRect().width - available);
    }),
  ).toBeLessThan(1);
}

test("project settings manage reusable colored labels across live ticket views", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "LABELSET", name: "Label settings" },
    })
  ).json();
  const ticket = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Ticket with managed labels", labels: ["bug", "keep"] },
    })
  ).json();
  const observer = await page.context().newPage();
  await observer.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  await expect(
    observer.locator(".ticket-properties [data-label-color]").filter({ hasText: /^bug$/ }),
  ).toHaveAttribute("data-label-color", "gray");
  await page.goto(`/projects/${project.id}/settings?section=labels`);
  await expect(page.getByRole("heading", { name: "Labels", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit label bug", exact: true }).click();
  await page.getByRole("textbox", { name: "Label name", exact: true }).fill("Defect");
  await page.getByRole("button", { name: "red label color", exact: true }).click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const liveLabel = observer
    .locator(".ticket-properties [data-label-color]")
    .filter({ hasText: /^Defect$/ });
  await expect(liveLabel).toHaveAttribute("data-label-color", "red");
  await page.getByRole("button", { name: "Edit label Defect", exact: true }).click();
  await page.getByRole("button", { name: "orange label color", exact: true }).click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(liveLabel).toHaveAttribute("data-label-color", "orange");
  await page.getByRole("button", { name: "New label", exact: true }).click();
  await page.getByRole("textbox", { name: "Label name", exact: true }).fill("release, ready");
  await page.getByRole("button", { name: "purple label color", exact: true }).click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Edit label release, ready", exact: true }),
  ).toBeVisible();
  await (await openSearch(page, "Search labels")).fill("release");
  await expect(page.getByRole("button", { name: "Edit label Defect", exact: true })).toHaveCount(0);
  await page.goto(`/projects/${project.id}`);
  const table = page.getByRole("table", { name: "Tickets" });
  await expect(
    table.locator('[data-label-color="orange"]').filter({ hasText: /^Defect$/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Ticket from managed label");
  await page.getByRole("button", { name: "Edit labels", exact: true }).click();
  await page.getByRole("button", { name: "Choose labels", exact: true }).click();
  await page.getByRole("option", { name: "release, ready", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(
    page
      .getByRole("dialog")
      .locator('[data-label-color="purple"]')
      .filter({ hasText: /release, ready/ })
      .first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Create ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    table.locator('[data-label-color="purple"]').filter({ hasText: /^release, ready$/ }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${project.id}/settings?section=labels`);
  await expect(page.getByRole("combobox", { name: "Settings section", exact: true })).toContainText(
    "Labels",
  );
  const labelRow = page
    .locator('[data-slot="item"]')
    .filter({ has: page.getByRole("button", { name: "Edit label release, ready", exact: true }) });
  expect((await labelRow.boundingBox())!.height).toBeLessThanOrEqual(72);
  await page.getByRole("button", { name: "Edit label release, ready", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "purple label color", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Delete label Defect", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete label Defect", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(liveLabel).toHaveCount(0);
  const stored = await (
    await page.request.get(`/api/v1/projects/${project.id}/tickets/${ticket.id}`)
  ).json();
  expect(stored.ticket.labels).toEqual(["keep"]);
  await observer.close();
});

test("workspace labels reach every project and adopt same-name project labels explicitly", async ({
  page,
}) => {
  await signIn(page);
  const workspace = await (
    await page.request.post("/api/v1/workspaces", {
      data: { name: "Shared labels", slug: "shared-labels" },
    })
  ).json();
  const [first, second] = await Promise.all(
    [
      ["WSLABELA", "Label consumer"],
      ["WSLABELB", "Label adopter"],
    ].map(async ([key, name]) =>
      (
        await page.request.post("/api/v1/projects", {
          data: { workspaceId: workspace.id, visibility: "workspace", key, name },
        })
      ).json(),
    ),
  );
  await page.request.post(`/api/v1/projects/${second.id}/tickets`, {
    data: { title: "Uses a project bug label", labels: ["bug"] },
  });
  await page.goto(`/workspaces/${workspace.id}/settings?section=labels`);
  await expect(page.getByRole("heading", { name: "Labels", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New label", exact: true }).click();
  await page.getByRole("textbox", { name: "Label name", exact: true }).fill("Shared");
  await page.getByRole("button", { name: "teal label color", exact: true }).click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit label Shared", exact: true })).toBeVisible();
  // A name projects already define is adopted only after an explicit choice.
  await page.getByRole("button", { name: "New label", exact: true }).click();
  await page.getByRole("textbox", { name: "Label name", exact: true }).fill("bug");
  await page.getByRole("button", { name: "red label color", exact: true }).click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  const adopt = page.getByRole("checkbox", { name: "Adopt the project labels", exact: true });
  await expect(adopt).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("WSLABELB");
  await adopt.click();
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("1 ticket", { exact: true })).toBeVisible();

  await page.goto(`/projects/${first.id}/settings?section=labels`);
  const sharedRow = page.locator('[data-slot="item"]').filter({ hasText: "Shared" });
  await expect(sharedRow).toContainText("Workspace");
  await expect(page.getByRole("button", { name: "Edit label Shared", exact: true })).toHaveCount(0);
  await page.goto(`/projects/${first.id}`);
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Ticket with shared label");
  await page.getByRole("button", { name: "Edit labels", exact: true }).click();
  await page.getByRole("button", { name: "Choose labels", exact: true }).click();
  await page.getByRole("option", { name: "Shared", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Create ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page
      .getByRole("table", { name: "Tickets" })
      .locator('[data-label-color="teal"]')
      .filter({ hasText: /^Shared$/ }),
  ).toBeVisible();
  const catalog = await (
    await page.request.get(`/api/v1/projects/${second.id}/labels/catalog`)
  ).json();
  expect(catalog.map(({ scope, name }: { scope: string; name: string }) => [scope, name])).toEqual([
    ["workspace", "bug"],
    ["workspace", "Shared"],
  ]);
});

test("priority icons distinguish every level and keep names in pickers", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "PRIORITYUX", name: "Priority icons" },
    })
  ).json();
  for (const priority of priorities)
    expect(
      (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title: `Priority ${priority}`, priority },
        })
      ).ok(),
    ).toBe(true);
  await page.goto(`/projects/${project.id}`);
  const table = page.getByRole("table", { name: "Tickets" });
  await expect(ticketRows(page)).toHaveCount(priorities.length);
  const glyphs = await table
    .locator('td[data-column="priority"] svg')
    .evaluateAll((icons) => icons.map((icon) => icon.innerHTML));
  expect(new Set(glyphs).size).toBe(priorities.length);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const priority of priorities) {
      const cell = table
        .getByRole("row")
        .filter({ has: page.getByRole("link", { name: `Priority ${priority}`, exact: true }) })
        .locator('[data-column="priority"]');
      const name =
        priority === "none" ? priorityLabels[priority] : `${priorityLabels[priority]} priority`;
      await expect(cell.getByRole("img", { name, exact: true })).toBeVisible();
      await expect(cell.getByRole("img")).toHaveAttribute("title", name);
      await expect(cell).toHaveText("");
    }
  }
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page
    .locator('[data-slot="popover-content"]')
    .getByRole("combobox", { name: "Priority", exact: true })
    .click();
  for (const priority of priorities) {
    const option = page.getByRole("option", { name: priorityLabels[priority], exact: true });
    await expect(option).toBeVisible();
    await expect(option.locator('[data-slot="badge"] svg')).toHaveCount(1);
  }
  await page.getByRole("option", { name: "Urgent", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(ticketRows(page)).toHaveCount(1);
  await expect(table.getByRole("link", { name: "Priority urgent", exact: true })).toBeVisible();
});

test("the agent readiness filter keeps the tickets only people can do through a reload and a saved view", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "READYUX", name: "Agent readiness" },
    })
  ).json();
  for (const [title, automationReady] of [
    ["Agent ticket", true],
    ["Person ticket", false],
  ] as const) {
    const result = await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title, automationReady },
    });
    expect(result.ok()).toBe(true);
  }
  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 2);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const readiness = page.getByRole("combobox", { name: "Agent readiness", exact: true });
  await expect(readiness).toBeVisible();
  await readiness.click();
  await expect(page.getByRole("option", { name: "Ready for agents", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "Needs a person", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const onlyPersonTicket = async () => {
    await expect(ticketRows(page)).toHaveCount(1);
    await expect(ticketRows(page).first()).toContainText("Person ticket");
  };
  await onlyPersonTicket();
  await expect(
    page.getByRole("button", { name: "Agent readiness: Needs a person", exact: true }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get("automation")).toContain("manual");
  await page.reload();
  await onlyPersonTicket();
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Needs a person");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expectTicketCount(page, 2);
  await chooseTicketView(page, "Needs a person");
  await onlyPersonTicket();
});

test("the eligibility filter, saved views, row reasons, dependency links, restricted redaction, and expiry refresh work end to end", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "ELIGUX", name: "Claim eligibility" },
    })
  ).json();
  const restricted = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "SECRETD", name: "Private dependency" },
    })
  ).json();
  const secretBlocker = await (
    await page.request.post(`/api/v1/projects/${restricted.id}/tickets`, {
      data: { title: "Top secret blocker title" },
    })
  ).json();
  const create = async (title: string, fields: Record<string, unknown> = {}) => {
    const response = await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: {
        title,
        description: "Clear requirements.",
        acceptanceCriteria: "Verified by tests.",
        difficulty: "med",
        automationReady: true,
        ...fields,
      },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  await create("Ready work");
  const prerequisite = await create("Prerequisite work", { automationReady: false });
  await create("Blocked work", { blockedBy: [prerequisite.id] });
  await create("Missing requirements work", { difficulty: null });
  await create("Held work", { holdReason: "Waiting on design" });
  const expiring = await create("Expiring claim work");
  const expiringClaim = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets/${expiring.id}/claim`, {
      data: { workerId: "worker-expiring", leaseSeconds: 60 },
    })
  ).json();
  await create("Restricted blocked work", { blockedBy: [secretBlocker.id] });

  const detailFetches: string[] = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (
      request.method() === "GET" &&
      pathname.startsWith(`/api/v1/projects/${project.id}/tickets/`) &&
      pathname !== `/api/v1/projects/${project.id}/tickets`
    )
      detailFetches.push(pathname);
  });

  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 7);
  expect(detailFetches).toEqual([]);

  const row = (title: string) =>
    ticketRows(page).filter({ has: page.getByRole("link", { name: title, exact: true }) });
  await expect(row("Ready work")).toContainText("Ready to claim");
  await expect(row("Missing requirements work")).toContainText("Missing difficulty");
  await expect(row("Held work")).toContainText("Held: Waiting on design");
  await expect(row("Expiring claim work")).toContainText("Claimed by worker-expiring");
  await expect(row("Blocked work")).toContainText(`Blocked by ${prerequisite.key}`);

  // Clicking the accessible dependency link opens the preview sheet without leaving the list.
  await row("Blocked work").getByRole("link", { name: prerequisite.key, exact: true }).click();
  const sheet = page.getByRole("dialog", { name: prerequisite.title });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Agent work has not been enabled");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  // Filter by Eligibility = Dependency blocked, persist through reload and saved view.
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const eligibility = page.getByRole("combobox", { name: "Eligibility", exact: true });
  await expect(eligibility).toBeVisible();
  await eligibility.click();
  await page.getByRole("option", { name: "Dependency blocked", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(ticketRows(page)).toHaveCount(2);
  expect(new URL(page.url()).searchParams.get("eligibility")).toContain("blocked");
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Blocked queue");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expectTicketCount(page, 7);
  await chooseTicketView(page, "Blocked queue");
  await expect(ticketRows(page)).toHaveCount(2);

  // Combine independent Agent readiness = Needs a person with Eligibility = Held.
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expectTicketCount(page, 7);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("combobox", { name: "Agent readiness", exact: true }).click();
  await page.getByRole("option", { name: "Needs a person", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "Eligibility", exact: true }).click();
  await page.getByRole("option", { name: "Held", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(ticketRows(page)).toHaveCount(1);
  await expect(ticketRows(page).first()).toContainText("Held work");

  // Clear filters, expire the claim shortly in the future, and verify live expiry refresh + recovery wording.
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expectTicketCount(page, 7);
  expect(
    (
      await page.request.post("/_fixtures/expire-claim", {
        data: { claimId: expiringClaim.id, offsetMs: 400 },
      })
    ).ok(),
  ).toBe(true);
  // Reload once so the client sees the shortened expiresAt, then wait for automatic expiry refresh.
  await page.reload();
  await expect(row("Expiring claim work")).toContainText("Expired claim — recovery required");

  // Completing the prerequisite live-refreshes Blocked work to Ready to claim.
  expect(
    (
      await page.request.patch(`/api/v1/projects/${project.id}/tickets/${prerequisite.id}`, {
        data: { expectedVersion: prerequisite.version, changes: { status: "done" } },
      })
    ).ok(),
  ).toBe(true);
  await expect(row("Blocked work")).toContainText("Ready to claim");

  // Isolated reader without access to SECRETD sees restricted dependency wording and zero leaked data.
  const email = `elig-reader-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = "Reader fixture password 42!";
  expect(
    (
      await page.request.post("/api/auth/admin/create-user", {
        headers: { Origin: new URL(page.url()).origin },
        data: { name: "Elig Reader", email, password, role: "user" },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await page.request.post(`/api/v1/projects/${project.id}/members`, {
        data: { email, role: "reader" },
      })
    ).ok(),
  ).toBe(true);
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const reader = await context.newPage();
    await reader.goto("/login");
    await useEmailLogin(reader);
    await reader.getByLabel("Email", { exact: true }).fill(email);
    await reader.getByLabel("Password", { exact: true }).fill(password);
    await reader.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(reader.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    await reader.goto(`/projects/${project.id}`);
    const restrictedRow = ticketRows(reader).filter({ hasText: "Restricted blocked work" });
    await expect(restrictedRow).toContainText("Blocked by a restricted dependency");
    await expect(restrictedRow).not.toContainText(secretBlocker.key);
    await expect(restrictedRow).not.toContainText("Top secret blocker title");
    await expect(restrictedRow.getByRole("link")).toHaveCount(1);
  } finally {
    await context.close();
  }
});

test("list properties persist and labels filter and sort the entire project", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "LABELUX", name: "Ticket list preferences" },
    })
  ).json();
  for (let i = 1; i <= 51; i++) {
    const result = await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: {
        title: `Ticket ${String(i).padStart(2, "0")} with readable requirements`,
        labels: i === 51 ? ["rare, quoted 'label'"] : ["standard"],
        scopes: ["web"],
        difficulty: "med",
      },
    });
    expect(result.ok()).toBe(true);
  }
  await page.goto(`/projects/${project.id}`);
  const table = page.getByRole("table", { name: "Tickets" });
  for (const width of [1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(ticketRows(page).first()).toBeVisible();
    await expectFullWidth(table);
    expect((await table.locator('th[data-column="key"]').boundingBox())!.width).toBeCloseTo(100, 0);
  }
  await expect(table.locator('td[data-column="labels"]').first()).toContainText("standard");
  await expectTicketCount(page, 51);
  await page.locator(".table-scroll").evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(table.getByText("rare, quoted 'label'", { exact: true })).toBeVisible();
  await page.locator(".table-scroll").evaluate((node) => {
    node.scrollTop = 0;
  });
  await page.getByRole("button", { name: "Display", exact: true }).click();
  for (const property of ["Ticket", "Labels", "Status", "Priority", "Difficulty", "Due"])
    await page.getByRole("checkbox", { name: property, exact: true }).uncheck();
  await expect(table.locator("thead th")).toHaveCount(2);
  await expectFullWidth(table);
  await page.getByRole("button", { name: "Reset display", exact: true }).click();
  await page.getByRole("checkbox", { name: "Priority", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "Labels", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "Kind", exact: true }).check();
  await page.getByRole("checkbox", { name: "Scopes", exact: true }).check();
  await page.getByRole("checkbox", { name: "Assignee", exact: true }).check();
  await page.getByRole("checkbox", { name: "Created", exact: true }).check();
  await page.getByRole("checkbox", { name: "Updated", exact: true }).check();
  await page.reload();
  await expect(table.locator('[data-column="priority"]')).toHaveCount(0);
  await expect(table.locator('[data-column="labels"]')).toHaveCount(0);
  await expect(table.locator('td[data-column="kind"]').first()).toContainText(/feature/i);
  await expect(table.locator('td[data-column="scopes"]').first()).toContainText("web");
  await expect(table.locator('td[data-column="assigneeId"]').first()).toContainText("Unassigned");
  await expect(table.locator('td[data-column="createdAt"]').first()).not.toBeEmpty();
  await expectFullWidth(table);
  await page.getByRole("button", { name: "Display", exact: true }).click();
  await page.getByRole("button", { name: "Reset display", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Labels", exact: true })).toBeChecked();
  await choose(page, "Order by", "Labels");
  await page.getByRole("button", { name: "Display", exact: true }).click();
  await expect(ticketRows(page).first()).toContainText("Ticket 51");
  // Column headers sort too: first click uses the column's natural direction, second flips it.
  const ticketHeader = table.locator('th[data-column="key"]');
  await ticketHeader.getByRole("button", { name: "Ticket", exact: true }).click();
  await expect(ticketHeader).toHaveAttribute("aria-sort", "ascending");
  await expect(ticketRows(page).first().locator('td[data-column="key"]')).toHaveText("LABELUX-1");
  await ticketHeader.getByRole("button", { name: "Ticket", exact: true }).click();
  await expect(ticketHeader).toHaveAttribute("aria-sort", "descending");
  await expect(ticketRows(page).first().locator('td[data-column="key"]')).toHaveText("LABELUX-51");
  await page.getByRole("button", { name: "Display", exact: true }).click();
  await toggleDisplay(page, "None");
  await expect(page.getByRole("rowgroup", { name: "To do tickets" })).toHaveCount(0);
  await expectTicketCount(page, 51);
  await page.getByRole("button", { name: "Reset display", exact: true }).click();
  await expect(page.getByRole("rowgroup", { name: "To do tickets" })).toBeVisible();
  await expect(ticketHeader).not.toHaveAttribute("aria-sort");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("combobox", { name: "Label", exact: true }).click();
  await page.getByRole("combobox", { name: "Search labels", exact: true }).fill("rare");
  await page.getByRole("option", { name: /rare, quoted 'label'/ }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(ticketRows(page)).toHaveCount(1);
  await expect(ticketRows(page).first()).toContainText("LABELUX-51");
  await expect(
    page.getByRole("button", { name: "Label: rare, quoted 'label'", exact: true }),
  ).toBeVisible();
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Rare labels");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await expect(ticketRows(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expectTicketCount(page, 51);
  await chooseTicketView(page, "Rare labels");
  await expect(ticketRows(page)).toHaveCount(1);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(table.getByRole("link", { name: /Ticket 51/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    expect(await table.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(false);
  }
  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete view Rare labels", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete view Rare labels", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(await (await page.request.get(`/api/v1/projects/${project.id}/views`)).json()).toEqual([]);
  await expect(ticketRows(page)).toHaveCount(1);
});

test("selection floats without moving rows and retains selection on failed updates", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "SELECTUX", name: "Stable selection" },
    })
  ).json();
  for (const title of ["First selected ticket", "Second selected ticket"])
    expect(
      (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title, labels: ["ux"] },
        })
      ).ok(),
    ).toBe(true);
  await page.goto(`/projects/${project.id}`);
  const first = page.getByRole("row").filter({ hasText: "First selected ticket" });
  await expect(first).toBeVisible();
  const before = await first.boundingBox();
  await page.getByRole("checkbox", { name: "Select SELECTUX-1", exact: true }).check();
  const dock = page.getByRole("region", { name: "Selected tickets", exact: true });
  await expect(dock).toBeVisible();
  expect(Math.abs((await first.boundingBox())!.y - before!.y)).toBeLessThan(1);
  await page.getByRole("checkbox", { name: "Select SELECTUX-2", exact: true }).check();
  await expect(dock.getByRole("status")).toHaveText("2 selected");
  const bulkPath = `**/api/v1/projects/${project.id}/tickets/bulk`;
  await page.route(bulkPath, (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: "version_conflict", message: "Reload changed tickets" } },
    }),
  );
  // The failure refetch is held; until it lands the selection still holds stale versions.
  const listPath = (url: URL) => url.pathname === `/api/v1/projects/${project.id}/tickets`;
  const release = await holdRequests(page, listPath);
  const refetch = page.waitForRequest((request) => listPath(new URL(request.url())));
  await setProperty(dock, "Status", "In review");
  await refetch;
  const status = dock.getByRole("combobox", { name: "Status", exact: true });
  expect(await status.isDisabled()).toBe(true);
  release();
  await expect(page.getByText("Reload changed tickets", { exact: true })).toBeVisible();
  await expect(status).toBeEnabled();
  await page.unroute(listPath);
  await expect(dock.getByRole("status")).toHaveText("2 selected");
  await page.unroute(bulkPath);
  await setProperty(dock, "Status", "In review");
  await expect(dock).toHaveCount(0);
  await expect(first).toContainText("In review");
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("checkbox", { name: "Select SELECTUX-1", exact: true }).check();
    const box = await dock.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    expect(box!.height).toBeLessThanOrEqual(width >= 768 ? 64 : 128);
    await dock.getByRole("button", { name: "Clear selection", exact: true }).click();
  }
});

test("planning promotes, restores, and deletes complete selections with recovery", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "PLAN", name: "Planning project" },
    })
  ).json();
  for (const data of [
    { title: "First planned ticket", status: "backlog" },
    { title: "Second planned ticket", status: "backlog" },
    { title: "Active ticket", status: "todo" },
    { title: "Put away ticket", status: "done", archived: true },
    { title: "Shelved idea", status: "backlog", archived: true },
  ])
    expect((await page.request.post(`/api/v1/projects/${project.id}/tickets`, { data })).ok()).toBe(
      true,
    );
  await page.goto(`/projects/${project.id}`);
  await page.getByRole("link", { name: "Planning", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/planning`));
  await expect(page.getByRole("heading", { name: "Planning", exact: true })).toBeVisible();
  const planned = page.getByRole("rowgroup", { name: "Planned tickets", exact: true }),
    archived = page.getByRole("rowgroup", { name: "Archived tickets", exact: true });
  await expect(planned.locator(".ticket-row")).toHaveCount(2);
  await expect(archived.locator(".ticket-row")).toHaveCount(2);
  await expect(page.getByText("Active ticket", { exact: true })).toHaveCount(0);
  // Archived tickets are a group here, not a filter.
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const filters = page.getByRole("dialog", { name: "Filters", exact: true });
  await expect(filters.getByRole("combobox", { name: "Status", exact: true })).toBeVisible();
  await expect(filters.getByRole("combobox", { name: "Archived", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const dock = page.getByRole("region", { name: "Selected tickets", exact: true }),
    more = dock.getByRole("button", { name: "More actions", exact: true }),
    action = (name: string) => page.getByRole("menuitem", { name, exact: true });
  await page.getByRole("checkbox", { name: "Select PLAN-1", exact: true }).check();
  await expect(dock.getByRole("status")).toHaveText("1 of 4 selected");
  await more.click();
  await action("Move to To do").click();
  await expect(planned.locator(".ticket-row")).toHaveCount(1);
  // An archived backlog ticket is restored, not promoted.
  const shelved = page.getByRole("checkbox", { name: "Select PLAN-5", exact: true });
  await shelved.check();
  await more.press("Enter");
  await expect(action("Restore selected")).toBeVisible();
  await expect(action("Move to To do")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await shelved.uncheck();
  // A whole section selects from the keyboard.
  await page.getByRole("checkbox", { name: "Select Archived tickets", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(dock.getByRole("status")).toHaveText("2 of 3 selected");
  // The previous toast sits over the toolbar; the actions work from the keyboard.
  await more.press("Enter");
  await expect(action("Archive selected")).toHaveCount(0);
  await action("Restore selected").press("Enter");
  await expect(archived).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Select Planned tickets", exact: true }).check();
  await expect(dock.getByRole("status")).toHaveText("2 selected");
  const remove = async () => {
    await more.press("Enter");
    await action("Delete selected").press("Enter");
  };
  await remove();
  const confirm = page.getByRole("alertdialog", { name: "Delete selected", exact: true });
  await expect(confirm).toContainText(
    "Permanently delete 2 tickets from Planning project planning (2 Planned)",
  );
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(dock.getByRole("status")).toHaveText("2 selected");
  const deletePath = `**/api/v1/projects/${project.id}/tickets/bulk-delete`;
  await page.route(deletePath, (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: "version_conflict", message: "Reload changed tickets" } },
    }),
  );
  await remove();
  await confirm.getByRole("button", { name: "Delete selected", exact: true }).click();
  await expect(confirm.getByText("Reload changed tickets", { exact: true })).toBeVisible();
  // The open dialog hides the list from the accessibility tree; the row is still there.
  await expect(
    page.locator(".ticket-row").filter({ hasText: "Second planned ticket" }),
  ).toHaveCount(1);
  await page.unroute(deletePath);
  await confirm.getByRole("button", { name: "Delete selected", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText("Deleted 2 tickets", { exact: true })).toBeVisible();
  await expect(page.getByText("Nothing planned or archived", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Active work", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}(\\?|$)`));
  for (const title of ["First planned ticket", "Active ticket", "Put away ticket"])
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  for (const title of ["Second planned ticket", "Shelved idea"])
    await expect(page.getByText(title, { exact: true })).toHaveCount(0);
});

test("a mixed selection applies the first row's value to every ticket", async ({ page }) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "MIXED", name: "Mixed selection" } })
  ).json();
  for (const [title, status] of [
    ["Mixed todo ticket", "todo"],
    ["Mixed progress ticket", "in_progress"],
  ])
    expect(
      (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title, status },
        })
      ).ok(),
    ).toBe(true);
  await page.goto(`/projects/${project.id}`);
  await page.getByRole("checkbox", { name: "Select MIXED-1", exact: true }).check();
  await page.getByRole("checkbox", { name: "Select MIXED-2", exact: true }).check();
  const dock = page.getByRole("region", { name: "Selected tickets", exact: true });
  await setProperty(dock, "Status", "To do");
  await expect(dock).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: "Mixed progress ticket" })).toContainText(
    "To do",
  );
});

test("bulk edits replace labels, set and clear due dates, and change difficulty", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", { data: { key: "BULKSET", name: "Bulk set" } })
  ).json();
  for (const [title, label] of [
    ["Bulk labelled ux", "ux"],
    ["Bulk labelled api", "api"],
  ])
    expect(
      (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title, labels: [label] },
        })
      ).ok(),
    ).toBe(true);
  const stored = async () =>
    parseOutput<"list_tickets", { view: "full" }>(
      "list_tickets",
      await (await page.request.get(`/api/v1/projects/${project.id}/tickets`)).json(),
    ).items;
  await page.goto(`/projects/${project.id}`);
  const dock = page.getByRole("region", { name: "Selected tickets", exact: true });
  const selectBoth = async () => {
    for (const key of ["BULKSET-1", "BULKSET-2"])
      await page.getByRole("checkbox", { name: `Select ${key}`, exact: true }).check();
    await expect(dock.getByRole("status")).toHaveText("2 selected");
  };
  await selectBoth();
  await dock.getByRole("button", { name: "Edit labels: mixed", exact: true }).click();
  const labels = page.getByLabel("Labels", { exact: true });
  await expect(page.locator('[data-slot="popover-content"]').getByText("ux")).toHaveCount(0);
  await labels.fill("shared");
  await labels.press("Enter");
  await page.getByRole("button", { name: "Replace labels", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect
    .poll(async () => (await stored()).map((ticket) => ticket.labels))
    .toEqual([["shared"], ["shared"]]);
  await selectBoth();
  // A pending write disables every control so the same edit cannot be applied twice.
  const bulkPath = `**/api/v1/projects/${project.id}/tickets/bulk`;
  const release = await holdRequests(page, bulkPath);
  await setProperty(dock, "Difficulty", "High");
  await expect(dock.getByRole("combobox", { name: "Status", exact: true })).toBeDisabled();
  await expect(dock.getByRole("button", { name: "Due date", exact: true })).toBeDisabled();
  release();
  await expect(dock).toHaveCount(0);
  await page.unroute(bulkPath);
  await expect
    .poll(async () => (await stored()).map((ticket) => ticket.difficulty))
    .toEqual(["high", "high"]);
  await selectBoth();
  await dock.getByRole("button", { name: "Due date", exact: true }).click();
  await page.getByRole("button", { name: /^Today/ }).click();
  await expect(dock).toHaveCount(0);
  await expect
    .poll(async () => (await stored()).every((ticket) => ticket.dueAt !== null))
    .toBe(true);
  await selectBoth();
  await dock.getByRole("button", { name: "Due date", exact: true }).click();
  await page.getByRole("button", { name: "Clear due date", exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect
    .poll(async () => (await stored()).map((ticket) => ticket.dueAt))
    .toEqual([null, null]);
  await selectBoth();
  await dock.getByRole("button", { name: "Edit labels: shared", exact: true }).click();
  await page.getByRole("button", { name: "Clear labels", exact: true }).click();
  await expect.poll(async () => (await stored()).map((ticket) => ticket.labels)).toEqual([[], []]);
});

test("relationships can be created from either direction with readable inverse labels", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "LINKUX", name: "Relationship directions" },
    })
  ).json();
  const current = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Current deliverable" },
    })
  ).json();
  const prerequisite = await (
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title: "Selected prerequisite" },
    })
  ).json();
  await page.goto(`/projects/${project.id}/tickets/${current.id}`);
  await page.getByRole("button", { name: "Add relationship", exact: true }).click();
  await page.getByRole("menuitem", { name: "Link existing ticket", exact: true }).click();
  await page.getByRole("combobox", { name: "Relationship", exact: true }).click();
  for (const name of [
    "Is blocked by",
    "Duplicates",
    "Is duplicated by",
    "Causes",
    "Is caused by",
    "Clones",
    "Is cloned by",
    "Implements",
    "Is implemented by",
    "Reviews",
    "Is reviewed by",
  ])
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
  await page.getByRole("option", { name: "Is blocked by", exact: true }).click();
  await page.getByRole("combobox", { name: "Ticket", exact: true }).click();
  await page.getByRole("combobox", { name: "Search ticket", exact: true }).fill(prerequisite.key);
  await page.getByRole("option", { name: new RegExp(prerequisite.title) }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Add relationship", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Is blocked by", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("link", { name: `${prerequisite.key} · ${prerequisite.title}`, exact: true }),
  ).toBeVisible();
  const links = await (
    await page.request.get(`/api/v1/projects/${project.id}/tickets/${current.id}/relations`)
  ).json();
  expect(links[0].sourceId).toBe(prerequisite.id);
  expect(links[0].targetId).toBe(current.id);
  await page.goto(`/projects/${project.id}/tickets/${prerequisite.id}`);
  await expect(page.getByText("Blocks", { exact: true })).toBeVisible();
});
test("a preview sheet opens the highlighted ticket over the list and returns to its row", async ({
  page,
}) => {
  await signIn(page);
  const workspace = await (
    await page.request.post("/api/v1/workspaces", { data: { name: "Peek", slug: "peek" } })
  ).json();
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "PEEK", name: "Peek", workspaceId: workspace.id },
    })
  ).json();
  const created: { id: string }[] = [];
  for (const title of ["Alpha", "Bravo", "Charlie"])
    created.push(
      await (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, { data: { title } })
      ).json(),
    );
  await page.goto(`/projects/${project.id}?sort=number&order=asc`);
  await expect(ticketRows(page)).toHaveCount(3);
  await recordMotion(page);
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  await page.keyboard.press("j");
  await page.keyboard.press(" ");
  const bravo = page.getByRole("dialog", { name: "Bravo", exact: true });
  await expect(bravo).toBeVisible();
  await expectMotion(page, sheetMotion("enter"));
  await expect(page).toHaveURL(/sort=number/);
  await expect(page).toHaveURL(new RegExp(`peek=${created[1]!.id}`));
  // The list behind keeps its rows, highlight, and selection; the modal sheet hides it from
  // assistive technology, so these checks use the DOM.
  await expect(page.locator("tr.ticket-row")).toHaveCount(3);
  await expect(page.locator("tr[data-selected=true]")).toContainText("Alpha");
  await expect(page.locator("tr[data-active=true]")).toContainText("Bravo");
  // The preview is the ticket detail: its property edits reach the list row.
  await setProperty(bravo, "Priority", "High");
  await expect(page.locator("tr[data-active=true] [data-priority=high]")).toHaveCount(1);
  await expect(page.locator("[data-slot=popover-content]")).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(page.getByRole("dialog", { name: "Charlie", exact: true })).toBeVisible();
  await expect(page.locator("tr[data-active=true]")).toContainText("Charlie");
  await page.keyboard.press("Escape");
  await expectMotion(page, sheetMotion("exit"));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).not.toHaveURL(/peek=/);
  await expect(page.locator("tr[data-active=true] .ticket-title")).toBeFocused();
  // Space on a control inside the highlighted row keeps the control's own behavior.
  await page.locator("tr[data-active=true] td[data-column=status] [role=combobox]").focus();
  await page.keyboard.press(" ");
  await expect(page.getByRole("option", { name: /In progress/ })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Charlie", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-slot=popover-content]")).toHaveCount(0);
  await page.locator("tr[data-active=true] .ticket-title").focus();
  // Back closes a preview opened from the list.
  await page.keyboard.press(" ");
  await expect(page.getByRole("dialog", { name: "Charlie", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}\\?`));
  // The context menu opens a preview without the keyboard.
  await ticketRows(page).filter({ hasText: "Alpha" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Alpha", exact: true })).toBeVisible();
  // A refreshed preview resolves from the URL and hands over to the full page.
  await page.reload();
  const alpha = page.getByRole("dialog", { name: "Alpha", exact: true });
  await expect(alpha).toBeVisible();
  await alpha.getByRole("link", { name: "Open in full page", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/tickets/${created[0]!.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  // My work keeps showing a preview whose edit removes its row from the list.
  const me = (await (await page.request.get("/api/auth/get-session")).json()).user;
  await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
    data: { title: "Delta", assigneeId: me.id },
  });
  await page.goto("/my-work");
  await page.locator("tr.ticket-row", { hasText: "Delta" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click();
  const delta = page.getByRole("dialog", { name: "Delta", exact: true });
  await setProperty(delta, "Status", "Done");
  await expect(page.locator("tr.ticket-row", { hasText: "Delta" })).toHaveCount(0);
  await expect(delta).toBeVisible();
  await expect(delta.getByRole("combobox", { name: "Status", exact: true })).toContainText("Done");
  await page.reload();
  await expect(page.getByRole("dialog", { name: "Delta", exact: true })).toBeVisible();
});
test("keyboard highlight walks the list, opens tickets, and the detail steps through the same order", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "KEYNAV", name: "Keyboard navigation" },
    })
  ).json();
  const me = (await (await page.request.get("/api/auth/get-session")).json()).user;
  for (const [index, title] of ["Alpha", "Bravo", "Charlie"].entries())
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: { title, ...(index === 1 ? { assigneeId: me.id } : {}) },
    });
  await page.goto("/");
  await expect(
    page.locator(".project-list").getByRole("listitem").filter({ hasText: "Keyboard navigation" }),
  ).toContainText("3 open");
  await page.goto(`/projects/${project.id}`);
  await expect(ticketRows(page)).toHaveCount(3);
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(page.locator("tr[data-active=true]")).toHaveCount(1);
  await expect(page.locator("tr[data-active=true]")).toContainText("KEYNAV-2");
  await page.keyboard.press("x");
  await expect(page.getByRole("region", { name: "Selected tickets", exact: true })).toBeVisible();
  await page.keyboard.press("x");
  await page.keyboard.press("s");
  await page.getByRole("option", { name: /In progress/ }).click();
  await expect(page.locator("tr[data-active=true]")).toContainText("In progress");
  await page.keyboard.press("Enter");
  // The status change moved Bravo into the In progress section, which renders last.
  await expect(page.getByRole("heading", { name: "Bravo", exact: true })).toBeVisible();
  await expect(page.getByText("3 / 3", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next ticket", exact: true })).toBeDisabled();
  await page.keyboard.press("k");
  await expect(page.getByRole("heading", { name: "Charlie", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Previous ticket", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous ticket", exact: true })).toBeDisabled();
  await page.goto(`/projects/${project.id}`);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await choose(page, "Assignee", "Me");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(ticketRows(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Assignee: Me", exact: true })).toBeVisible();
  // Several values match any of them; "Is not" excludes them instead.
  await page.getByRole("button", { name: "Filters (1)", exact: true }).click();
  await choose(page, "Assignee", "Unassigned");
  await expect(ticketRows(page)).toHaveCount(3);
  await page.getByRole("button", { name: "Is not", exact: true }).click();
  await expect(ticketRows(page)).toHaveCount(0);
  await page.getByRole("option", { name: "Unassigned", exact: true }).click();
  await expect(ticketRows(page)).toHaveCount(2);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const chip = page.getByRole("button", { name: "Assignee is not: Me", exact: true });
  await expect(chip).toBeVisible();
  await page.reload();
  await expect(ticketRows(page)).toHaveCount(2);
  await chip.click();
  await expect(ticketRows(page)).toHaveCount(3);
});

test("multi-batch bulk edits show progress, coalesce refresh, reconcile stale versions, and replay uncertain batches", async ({
  page,
}) => {
  await signIn(page);
  const project = parseOutput(
    "create_project",
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "BATCH", name: "Multi-batch selection" },
      })
    ).json(),
  );
  for (let start = 0; start < 201; start += 25) {
    await Promise.all(
      Array.from({ length: Math.min(25, 201 - start) }, async (_, offset) => {
        const index = start + offset + 1;
        const response = await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title: `Batch ticket ${index}`, status: "todo", priority: "medium" },
        });
        expect(response.ok()).toBe(true);
      }),
    );
  }
  await page.goto(`/projects/${project.id}`);
  await expect(page.locator("footer")).toHaveText("201 tickets");
  const selectAll = page.getByRole("checkbox", {
    name: "Select all displayed tickets",
    exact: true,
  });
  await expect(selectAll).toBeEnabled();
  await selectAll.check();
  const dock = page.getByRole("region", { name: "Selected tickets", exact: true });
  await expect(dock.getByRole("status")).toHaveText("201 selected");

  // Delete remains capped at 100 while multi-batch edits proceed.
  await dock.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(
    page.getByRole("menuitem", { name: "Delete up to 100 at once", exact: true }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");

  const bulkPath = `**/api/v1/projects/${project.id}/tickets/bulk`;
  const listUrl = `/api/v1/projects/${project.id}/tickets`;
  let listRequests = 0;
  const countList = (request: { url: () => string; method: () => string }) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === listUrl) listRequests++;
  };
  page.on("request", countList);

  const bulkInput = operations.bulk_update_tickets.input.omit({ projectId: true });
  type BulkBody = ReturnType<typeof bulkInput.parse>;
  const bulkBodies: BulkBody[] = [];
  let releaseBatch2: (() => void) | undefined;
  let enteredBatch2: (() => void) | undefined;
  const batch2Ready = new Promise<void>((resolve) => {
    enteredBatch2 = resolve;
  });
  let batch2Held = false;
  let listRequestsDuringBatch2 = -1;
  await page.route(bulkPath, async (route) => {
    const body = bulkInput.parse(route.request().postDataJSON());
    bulkBodies.push(body);
    if (bulkBodies.length === 2 && !batch2Held) {
      batch2Held = true;
      const victim = body.tickets[0]!;
      const bump = await page.request.patch(
        `/api/v1/projects/${project.id}/tickets/${victim.ticketId}`,
        {
          data: {
            expectedVersion: victim.expectedVersion,
            changes: { title: "Bumped concurrently" },
          },
        },
      );
      expect(bump.ok()).toBe(true);
      listRequestsDuringBatch2 = listRequests;
      await new Promise<void>((resolve) => {
        releaseBatch2 = resolve;
        enteredBatch2?.();
      });
    }
    await route.continue();
  });

  await setProperty(dock, "Priority", "High");
  await batch2Ready;
  await expect(dock.getByRole("status")).toHaveText("Updating 100 of 201 (2/3)");
  // Batch 1 did not trigger a collection reload while batch 2 was in flight.
  expect(listRequestsDuringBatch2).toBe(0);
  releaseBatch2?.();

  const retryButton = dock.getByRole("button", {
    name: "Retry 101 remaining tickets",
    exact: true,
  });
  await expect(retryButton).toBeVisible();
  await expect(dock.getByRole("status")).toHaveText("100 of 201 updated · 101 remaining");
  await expect(retryButton).toBeEnabled();
  // One coalesced reload of the 8 section/page queries (3 todo pages + 5 other sections), not two reloads.
  expect(listRequests).toBe(8);
  expect(bulkBodies).toHaveLength(2);
  expect(bulkBodies[0]!.tickets).toHaveLength(100);
  expect(bulkBodies[1]!.tickets).toHaveLength(100);

  // Retry reconciles the bumped ticket's version and sends only the 101 unfinished items.
  listRequests = 0;
  await retryButton.click();
  await expect(dock).toHaveCount(0);
  expect(bulkBodies).toHaveLength(4);
  expect(bulkBodies[2]!.tickets).toHaveLength(100);
  expect(bulkBodies[3]!.tickets).toHaveLength(1);
  const batch1Ids = new Set(bulkBodies[0]!.tickets.map((item) => item.ticketId));
  for (const item of [...bulkBodies[2]!.tickets, ...bulkBodies[3]!.tickets])
    expect(batch1Ids.has(item.ticketId)).toBe(false);
  // Coalesced refresh after the two retry batches reloads only the 3 affected todo pages once, not twice.
  expect(listRequests).toBe(3);
  await page.unroute(bulkPath);

  // Part 2: Uncertain outcome (503 after server commit) replays the exact requestId receipt with zero duplicate events.
  const before = snapshotSchema.parse(
    await (await page.request.get(`/api/v1/snapshot?projectId=${project.id}`)).json(),
  );
  expect(before.tickets.every((ticket) => ticket.priority === "high")).toBe(true);
  await selectAll.check();
  await expect(dock.getByRole("status")).toHaveText("201 selected");

  const part2Bodies: BulkBody[] = [];
  let droppedBatch2 = false;
  await page.route(bulkPath, async (route) => {
    const body = bulkInput.parse(route.request().postDataJSON());
    part2Bodies.push(body);
    if (part2Bodies.length === 2 && !droppedBatch2) {
      droppedBatch2 = true;
      // Forward to the server so batch 2 commits and saves its receipt, then simulate a lost 503 response.
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      await route.fulfill({
        status: 503,
        json: { error: { code: "unavailable", message: "Gateway timeout" } },
      });
      return;
    }
    await route.continue();
  });

  await setProperty(dock, "Difficulty", "High");
  await expect(dock.getByRole("status")).toHaveText("100 of 201 updated · 101 remaining");
  await expect(retryButton).toBeVisible();
  await expect(retryButton).toBeEnabled();
  // Retrying a non-sorting edit patches cached rows in place with zero collection reloads.
  listRequests = 0;
  await retryButton.click();
  await expect(dock).toHaveCount(0);
  expect(listRequests).toBe(0);
  await page.unroute(bulkPath);
  page.off("request", countList);

  expect(part2Bodies).toHaveLength(4);
  expect(part2Bodies[1]!.requestId).toBeTruthy();
  expect(part2Bodies[2]!.requestId).toBe(part2Bodies[1]!.requestId);
  expect(part2Bodies[2]!.tickets).toEqual(part2Bodies[1]!.tickets);
  expect(part2Bodies[3]!.tickets).toHaveLength(1);

  const after = snapshotSchema.parse(
    await (await page.request.get(`/api/v1/snapshot?projectId=${project.id}`)).json(),
  );
  expect(BigInt(after.cursor) - BigInt(before.cursor)).toBe(201n);
  expect(after.tickets.every((ticket) => ticket.difficulty === "high")).toBe(true);
  const beforeVersion = new Map(before.tickets.map((ticket) => [ticket.id, ticket.version]));
  expect(
    after.tickets.every((ticket) => ticket.version === (beforeVersion.get(ticket.id) ?? 0) + 1),
  ).toBe(true);
});

test("unified filter popup supports slash search, kind and difficulty Is/Is not pickers, deep links, reset, and mobile layout", async ({
  page,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "FLTRUX", name: "Unified filters" },
    })
  ).json();
  for (const data of [
    { title: "Crash in parser", kind: "bug", difficulty: "high" },
    { title: "Small doc fix", kind: "documentation", difficulty: "low" },
    { title: "Medium feature", kind: "feature", difficulty: "med" },
  ]) {
    expect((await page.request.post(`/api/v1/projects/${project.id}/tickets`, { data })).ok()).toBe(
      true,
    );
  }
  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 3);
  // No standalone Search tickets button remains outside the unified Filters popup.
  await expect(page.getByRole("button", { name: "Search tickets", exact: true })).toHaveCount(0);

  // Slash shortcut opens the unified Filters popup and focuses Search tickets.
  await page.keyboard.press("/");
  const searchBox = page.getByRole("searchbox", { name: "Search tickets", exact: true });
  await expect(searchBox).toBeVisible();
  await expect(searchBox).toBeFocused();
  await searchBox.fill("parser");
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
  await expectTicketCount(page, 1);
  await expect(ticketRows(page).first()).toContainText("Crash in parser");
  await expect(page.getByRole("button", { name: "Filters (1)", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Search: parser", exact: true }).click();
  await expectTicketCount(page, 3);

  // Kind (Is and Is not) and Difficulty pickers live in the same popup and sync with the URL.
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await choose(page, "Kind", "Bug");
  await expectTicketCount(page, 1);
  await expect(ticketRows(page).first()).toContainText("Crash in parser");
  await page.getByRole("button", { name: "Is not", exact: true }).click();
  await expectTicketCount(page, 2);
  await page.keyboard.press("Escape");
  await choose(page, "Difficulty", "Medium");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expectTicketCount(page, 1);
  await expect(ticketRows(page).first()).toContainText("Medium feature");
  await expect(page.getByRole("button", { name: "Kind is not: Bug", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Difficulty: Medium", exact: true })).toBeVisible();
  const deepLink = page.url();
  expect(new URL(deepLink).searchParams.get("kindNot")).toContain("bug");
  expect(new URL(deepLink).searchParams.get("difficulty")).toContain("med");

  // Reloading preserves the deep link and both chips across desktop and 390px phone viewports.
  await page.reload();
  await expectTicketCount(page, 1);
  await expect(page.getByRole("button", { name: "Kind is not: Bug", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Filters (2)", exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  await page.getByRole("button", { name: "Filters (2)", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search tickets", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Reset filters", exact: true }).click();
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
  await expectTicketCount(page, 3);
});

test("saved views update in place with conflict checks, pin ordering, personal defaults, explicit empty override, deletion fallback, and user isolation", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "VIEWUX", name: "Saved views UX", visibility: "workspace" },
    })
  ).json();
  for (const data of [
    { title: "Hard bug", kind: "bug", difficulty: "high" },
    { title: "Easy bug", kind: "bug", difficulty: "low" },
    { title: "Feature work", kind: "feature", difficulty: "med" },
  ]) {
    expect((await page.request.post(`/api/v1/projects/${project.id}/tickets`, { data })).ok()).toBe(
      true,
    );
  }
  const email = "views-teammate@example.test",
    password = "Views teammate password 345!";
  expect(
    (
      await page.request.post("/api/auth/admin/create-user", {
        headers: { Origin: new URL(page.url()).origin },
        data: { email, password, name: "Views teammate", role: "user" },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await page.request.post(`/api/v1/projects/${project.id}/members`, {
        data: { email, role: "reader" },
      })
    ).ok(),
  ).toBe(true);

  await page.goto(`/projects/${project.id}?kind=bug`);
  await expectTicketCount(page, 2);
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Zeta bugs");
  await page.getByRole("checkbox", { name: "Pin to top of views", exact: true }).check();
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.goto(`/projects/${project.id}?kind=feature`);
  await openSaveView(page);
  await page.getByLabel("View name", { exact: true }).fill("Alpha features");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Pinned views appear before unpinned views in the Ticket views menu.
  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await expect(page.getByRole("menuitemradio")).toHaveText([
    "All tickets",
    "Zeta bugs",
    "Alpha features",
  ]);
  await page.getByRole("menuitemradio", { name: "Zeta bugs", exact: true }).click();
  await expectTicketCount(page, 2);

  const viewsBefore = await (await page.request.get(`/api/v1/projects/${project.id}/views`)).json();
  const zetaId: string = viewsBefore.find((view: { name: string }) => view.name === "Zeta bugs").id;

  // Modify filters while on Zeta bugs and update it in place without creating a duplicate.
  await page.getByRole("button", { name: "Filters (1)", exact: true }).click();
  await choose(page, "Difficulty", "High");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expectTicketCount(page, 1);

  // Metadata-only edit preserves the user's current modified list filters.
  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit view Zeta bugs", exact: true }).click();
  const metaDialog = page.getByRole("dialog", { name: "Edit view Zeta bugs", exact: true });
  await metaDialog
    .getByRole("checkbox", {
      name: "Update filters to match the current list",
      exact: true,
    })
    .uncheck();
  await metaDialog.getByLabel("View name", { exact: true }).fill("Zeta renamed");
  await metaDialog.getByRole("button", { name: "Update view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Difficulty: High", exact: true })).toBeVisible();
  await expectTicketCount(page, 1);

  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit view Zeta renamed", exact: true }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit view Zeta renamed", exact: true });
  await expect(
    editDialog.getByRole("checkbox", {
      name: "Update filters to match the current list",
      exact: true,
    }),
  ).toBeChecked();
  await editDialog.getByLabel("View name", { exact: true }).fill("Zeta critical");
  await editDialog
    .getByRole("checkbox", { name: "Use as default view for this project", exact: true })
    .check();
  await editDialog.getByRole("button", { name: "Update view", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const viewsAfterUpdate = await (
    await page.request.get(`/api/v1/projects/${project.id}/views`)
  ).json();
  expect(viewsAfterUpdate).toHaveLength(2);
  const updatedZeta = viewsAfterUpdate.find((view: { id: string }) => view.id === zetaId);
  expect(updatedZeta).toMatchObject({
    id: zetaId,
    name: "Zeta critical",
    pinned: true,
    isDefault: true,
    version: 3,
  });

  // Stale edit is rejected with a version conflict notice in the edit dialog.
  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit view Zeta critical", exact: true }).click();
  const staleDialog = page.getByRole("dialog", { name: "Edit view Zeta critical", exact: true });
  const concurrent = await page.request.patch(`/api/v1/projects/${project.id}/views/${zetaId}`, {
    data: { expectedVersion: 3, name: "Zeta concurrent" },
  });
  expect(concurrent.ok()).toBe(true);
  await staleDialog.getByLabel("View name", { exact: true }).fill("Stale overwrite");
  await staleDialog.getByRole("button", { name: "Update view", exact: true }).click();
  await expect(staleDialog.getByRole("alert")).toBeVisible();
  await staleDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Bare project URL applies the user's personal default view.
  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 1);
  await expect(ticketRows(page).first()).toContainText("Hard bug");

  // Explicit filter URL and explicit empty filter URL override the personal default.
  await page.goto(`/projects/${project.id}?kind=feature`);
  await expectTicketCount(page, 1);
  await expect(ticketRows(page).first()).toContainText("Feature work");
  await page.goto(`/projects/${project.id}?view=all`);
  await expectTicketCount(page, 3);
  await chooseTicketView(page, "All tickets");
  await page.reload();
  await expectTicketCount(page, 3);

  // A second user does not see or inherit the first user's views or default.
  const otherContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const teammate = await otherContext.newPage();
    await teammate.goto("/login");
    await useEmailLogin(teammate);
    await teammate.getByLabel("Email", { exact: true }).fill(email);
    await teammate.getByLabel("Password", { exact: true }).fill(password);
    await teammate.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(teammate.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
    await teammate.goto(`/projects/${project.id}`);
    await expectTicketCount(teammate, 3);
    await teammate.getByRole("button", { name: "Ticket views", exact: true }).click();
    await expect(teammate.getByRole("menuitemradio")).toHaveText(["All tickets"]);
  } finally {
    await otherContext.close();
  }

  // Deleting the default view falls back safely to All tickets on bare project navigation.
  await page.getByRole("button", { name: "Ticket views", exact: true }).click();
  await page.getByRole("menuitem", { name: "Manage views", exact: true }).click();
  const manager = page.getByRole("dialog", { name: "Manage views", exact: true });
  await manager.getByRole("button", { name: "Delete view Zeta concurrent", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete view Zeta concurrent", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 3);
});

test("quarantined intake reports and custom holds render once with neutral localized wording while keeping raw API and editor values", async ({
  page,
  playwright,
}) => {
  await signIn(page);
  const project = await (
    await page.request.post("/api/v1/projects", {
      data: { key: "INTAKEUX", name: "Intake hold presentation" },
    })
  ).json();
  const credential = await (
    await page.request.post("/api/v1/credentials", {
      data: {
        name: "Synthetic intake key",
        projectIds: [project.id],
        scopes: ["intake"],
      },
    })
  ).json();

  const rawIntakeHold = "Untrusted intake: human triage required";
  const similarCustomHold = `${rawIntakeHold} (needs legal sign-off)`;
  const customHold = "Waiting on design";

  const intakeClient = await playwright.request.newContext({
    baseURL: new URL(page.url()).origin,
  });
  let intakeReport: { id: string; key: string; title: string; version: number };
  try {
    const intakeResponse = await intakeClient.post(`/api/v1/projects/${project.id}/tickets`, {
      headers: { Authorization: `Bearer ${credential.key}` },
      data: {
        title: "Synthetic intake report",
        description: "Submitted by an external intake credential.",
        acceptanceCriteria: "Neutral hold wording is shown without claiming human triage.",
        kind: "bug",
        priority: "medium",
      },
    });
    expect(intakeResponse.ok()).toBe(true);
    intakeReport = await intakeResponse.json();
    expect(intakeReport).toMatchObject({
      automationReady: false,
      holdReason: rawIntakeHold,
    });
  } finally {
    await intakeClient.dispose();
  }

  const create = async (title: string, holdReason: string) => {
    const response = await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
      data: {
        title,
        description: "Clear requirements.",
        acceptanceCriteria: "Verified by tests.",
        difficulty: "med",
        automationReady: true,
        holdReason,
      },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const customTicket = await create("Custom held work", customHold);
  const similarTicket = await create("Similar custom held work", similarCustomHold);

  const row = (title: string) =>
    ticketRows(page).filter({ has: page.getByRole("link", { name: title, exact: true }) });

  await page.goto(`/projects/${project.id}`);
  await expectTicketCount(page, 3);
  await expect(row(intakeReport.title)).toContainText("Intake report · direct automation disabled");
  await expect(row(intakeReport.title)).not.toContainText(rawIntakeHold);
  await expect(row(customTicket.title)).toContainText(`Held: ${customHold}`);
  await expect(row(similarTicket.title)).toContainText(`Held: ${similarCustomHold}`);

  // Fresh intake report preview sheet describes the standard hold once with neutral wording.
  await row(intakeReport.title).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("dialog", { name: intakeReport.title, exact: true });
  await expect(preview).toBeVisible();
  const previewReadiness = preview
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Agent readiness", exact: true }) });
  await expect(
    previewReadiness.getByText("Intake report · direct automation disabled", { exact: true }),
  ).toHaveCount(1);
  await expect(previewReadiness.getByText(rawIntakeHold)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);

  // Trusted writer classifies the intake report while leaving it quarantined on the standard hold.
  const classifiedResponse = await page.request.patch(
    `/api/v1/projects/${project.id}/tickets/${intakeReport.id}`,
    {
      data: {
        expectedVersion: intakeReport.version,
        changes: {
          priority: "high",
          difficulty: "med",
          labels: ["bug", "intake", "triaged"],
        },
      },
    },
  );
  expect(classifiedResponse.ok()).toBe(true);
  const classified = await classifiedResponse.json();
  expect(classified).toMatchObject({
    automationReady: false,
    holdReason: rawIntakeHold,
    priority: "high",
    difficulty: "med",
  });

  // Full detail page of the classified intake report still shows the neutral hold once and keeps the raw editable value.
  await page.goto(`/projects/${project.id}/tickets/${intakeReport.id}`);
  await expect(page.getByRole("heading", { name: intakeReport.title, exact: true })).toBeVisible();
  const detailReadiness = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Agent readiness", exact: true }) });
  await expect(
    detailReadiness.getByText("Intake report · direct automation disabled", { exact: true }),
  ).toHaveCount(1);
  await expect(detailReadiness.getByText(rawIntakeHold)).toHaveCount(0);

  await page.getByRole("button", { name: "Edit ticket", exact: true }).click();
  const editor = page.getByRole("dialog", { name: `Edit ${intakeReport.key}`, exact: true });
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "More properties", exact: true }).click();
  await expect(page.getByLabel("Hold reason", { exact: true })).toHaveValue(rawIntakeHold);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);

  // Custom operator holds appear once in detail view without repeating the raw hold separately.
  await page.goto(`/projects/${project.id}/tickets/${customTicket.id}`);
  await expect(page.getByRole("heading", { name: customTicket.title, exact: true })).toBeVisible();
  await expect(detailReadiness.getByText(`Hold: ${customHold}`, { exact: true })).toHaveCount(1);
  await expect(detailReadiness.getByText(customHold, { exact: true })).toHaveCount(0);

  // Operator holds with text similar to the standard intake hold are preserved verbatim once.
  await page.goto(`/projects/${project.id}/tickets/${similarTicket.id}`);
  await expect(page.getByRole("heading", { name: similarTicket.title, exact: true })).toBeVisible();
  await expect(
    detailReadiness.getByText(`Hold: ${similarCustomHold}`, { exact: true }),
  ).toHaveCount(1);
  await expect(detailReadiness.getByText(similarCustomHold, { exact: true })).toHaveCount(0);
});

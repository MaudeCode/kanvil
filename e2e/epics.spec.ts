import type { Page } from "@playwright/test";
import { z } from "zod";
import { projectSchema } from "../packages/contracts/src/index.ts";
import { signIn, useEmailLogin } from "./auth.ts";
import { choose } from "./controls.ts";
import { expect, test } from "./test.ts";

// The Epic picker stays open while choices toggle and applies them when it closes.
async function toggleEpics(page: Page, ...names: string[]) {
  await page.getByRole("combobox", { name: "Epic", exact: true }).last().click();
  for (const name of names) await page.getByRole("option", { name, exact: true }).click();
  await page.keyboard.press("Escape");
}

test("the composer and detail page add and remove a ticket's Epics and offer an archived Epic only to leave it", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const project = projectSchema
    .pick({ id: true, workspaceId: true })
    .parse(
      await (
        await page.request.post("/api/v1/projects", { data: { key: "EPICS", name: "Epic work" } })
      ).json(),
    );
  const newEpic = async (title: string) =>
    z.object({ id: z.uuid(), version: z.number() }).parse(
      await (
        await page.request.post(`/api/v1/workspaces/${project.workspaceId}/epics`, {
          data: { title },
        })
      ).json(),
    );
  const launch = await newEpic("Launch");
  const migration = await newEpic("Migration");
  const archive = (epic: { id: string; version: number }) =>
    page.request.patch(`/api/v1/workspaces/${project.workspaceId}/epics/${epic.id}`, {
      data: { expectedVersion: epic.version, archived: true },
    });
  await archive(await newEpic("Finished"));

  await page.goto(`/projects/${project.id}`);
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  const composer = page.getByRole("dialog");
  await composer.getByLabel("Title", { exact: true }).fill("Plan the launch");
  const pill = composer.getByRole("combobox", { name: "Epic", exact: true });
  await expect(pill).toContainText("No epic");
  await pill.click();
  await expect(page.getByRole("option", { name: "Migration", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "Finished" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await toggleEpics(page, "Launch");
  await expect(pill).toContainText("Launch");
  await composer.getByRole("button", { name: "Create ticket", exact: true }).click();
  await expect(composer).toHaveCount(0);

  await page
    .locator(".ticket-row", { hasText: "Plan the launch" })
    .getByRole("link", { name: "Plan the launch", exact: true })
    .click();
  const properties = page.getByRole("region", { name: "Properties", exact: true });
  const row = properties.getByRole("combobox", { name: "Epic", exact: true });
  await expect(row).toContainText("Launch");
  // Adding an Epic keeps the first, and each links to its page.
  await toggleEpics(page, "Migration");
  await expect(row).toHaveText("LaunchMigration");
  await archive(migration);
  await page.reload();
  await expect(row).toHaveText("LaunchMigration");
  for (const name of ["Launch", "Migration"])
    await expect(
      properties.getByRole("link", { name: `Open epic ${name}`, exact: true }),
    ).toBeVisible();
  await row.click();
  await expect(page.getByRole("option", { name: "Launch", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  await toggleEpics(page, "Migration Archived");
  await expect(row).toHaveText("Launch");
  await choose(page, "Epic", "No epic");
  await expect(row).toContainText("No epic");

  // An Epic that allows other workspaces is offered there under its workspace's name.
  const home = z
    .array(z.object({ id: z.uuid(), name: z.string() }))
    .parse(await (await page.request.get("/api/v1/workspaces")).json())
    .find((workspace) => workspace.id === project.workspaceId);
  const away = z.object({ id: z.uuid() }).parse(
    await (
      await page.request.post("/api/v1/workspaces", {
        data: { name: "Away workspace", slug: "away-workspace" },
      })
    ).json(),
  );
  const visitor = projectSchema.pick({ id: true }).parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { workspaceId: away.id, key: "AWAY", name: "Away work" },
      })
    ).json(),
  );
  const guest = z.object({ id: z.uuid() }).parse(
    await (
      await page.request.post(`/api/v1/projects/${visitor.id}/tickets`, {
        data: { title: "Visit the launch" },
      })
    ).json(),
  );
  const offered = `${home?.name} / Launch`;
  await page.goto(`/projects/${visitor.id}/tickets/${guest.id}`);
  await row.click();
  await expect(page.getByRole("option", { name: offered, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.goto(`/workspaces/${project.workspaceId}/epics/${launch.id}`);
  const allow = page.getByRole("switch", {
    name: "Allow tickets from other workspaces",
    exact: true,
  });
  await expect(allow).not.toBeChecked();
  await allow.click();
  await expect(allow).toBeChecked();
  await page.goto(`/projects/${visitor.id}/tickets/${guest.id}`);
  await toggleEpics(page, offered);
  await expect(row).toContainText("Launch");
  await page.getByRole("link", { name: `Open epic ${offered}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Launch", exact: true })).toBeVisible();
  // The member keeps the setting on until it leaves.
  await allow.click();
  await expect(
    page.getByText("1 ticket from another workspace belongs to this Epic.", { exact: false }),
  ).toBeVisible();
  await expect(allow).toBeChecked();

  // A direct writer of the project outside its workspace still adds it to an Epic of their own.
  const origin = new URL(page.url()).origin,
    email = "dana@epics.test",
    password = "Epic guest password 234!";
  expect(
    (
      await page.request.post("/api/auth/admin/create-user", {
        headers: { Origin: origin },
        data: { email, password, name: "Dana Guest", role: "user" },
      })
    ).ok(),
  ).toBe(true);
  await page.request.post(`/api/v1/workspaces/${project.workspaceId}/members`, {
    data: { email, role: "reader" },
  });
  await page.request.post(`/api/v1/projects/${visitor.id}/members`, {
    data: { email, role: "writer" },
  });
  const second = z.object({ id: z.uuid() }).parse(
    await (
      await page.request.post(`/api/v1/projects/${visitor.id}/tickets`, {
        data: { title: "Visit as a guest" },
      })
    ).json(),
  );
  const context = await browser.newContext({ baseURL: origin });
  try {
    const dana = await context.newPage();
    await dana.goto("/login");
    await useEmailLogin(dana);
    await dana.getByLabel("Email", { exact: true }).fill(email);
    await dana.getByLabel("Password", { exact: true }).fill(password);
    await dana.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(dana.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    await dana.goto(`/projects/${visitor.id}/tickets/${second.id}`);
    const property = dana
      .getByRole("region", { name: "Properties", exact: true })
      .getByRole("combobox", { name: "Epic", exact: true });
    await expect(property).toBeVisible();
    await toggleEpics(dana, offered);
    await expect(property).toContainText(offered);
  } finally {
    await context.close();
  }
});

test("opens and edits a workspace Epic with discussion while member tickets use the ticket preview", async ({
  page,
}) => {
  await signIn(page);
  const project = projectSchema.pick({ id: true, workspaceId: true }).parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "EPICDETAIL", name: "Epic details" },
      })
    ).json(),
  );
  await page.goto(`/projects/${project.id}`);
  await page.getByRole("link", { name: "Epics", exact: true }).click();
  await page.getByRole("button", { name: "New epic", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Title", { exact: true }).fill("Ship the outcome");
  await editor
    .getByRole("textbox", { name: "Description", exact: true })
    .fill("A description for the whole outcome.");
  await editor
    .getByRole("textbox", { name: "Acceptance criteria", exact: true })
    .fill("The result works across projects.");
  await editor.getByRole("button", { name: "New epic", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Ship the outcome", exact: true })).toBeVisible();
  const epicId = z.uuid().parse(new URL(page.url()).pathname.split("/").at(-1));
  const newMember = async (title: string) =>
    z.object({ id: z.uuid(), key: z.string() }).parse(
      await (
        await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
          data: { title, epicId },
        })
      ).json(),
    );
  const ticket = await newMember("Deliver the member"),
    second = await newMember("Review the second member");
  await choose(page, "Status", "In progress");
  await choose(page, "Priority", "High");
  await page.getByRole("button", { name: "Edit epic", exact: true }).click();
  await editor
    .getByRole("textbox", { name: "Acceptance criteria", exact: true })
    .fill("Updated acceptance for the Epic.");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await page
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("An Epic discussion note.");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(
    page.locator("article").getByText("An Epic discussion note.", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toContainText(
    "In progress",
  );
  await expect(page.getByRole("combobox", { name: "Priority", exact: true })).toContainText("High");
  await expect(page.getByText("Updated acceptance for the Epic.", { exact: true })).toBeVisible();
  await expect(page.getByText("An Epic discussion note.", { exact: true })).toBeVisible();
  // A refreshed parent must not let an older form overwrite another writer's changes.
  await page.getByRole("button", { name: "Edit epic", exact: true }).click();
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("My unsaved Epic title");
  const epicPath = `/api/v1/workspaces/${project.workspaceId}/epics/${epicId}`;
  const current = z
    .object({ version: z.number() })
    .parse(await (await page.request.get(epicPath)).json());
  const remote = await page.request.patch(epicPath, {
    data: {
      expectedVersion: current.version,
      description: "Another writer's Epic description.",
    },
  });
  expect(remote.ok()).toBe(true);
  await expect(page.locator("#main")).toContainText("Another writer's Epic description.");
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === epicPath && response.request().method() === "PATCH",
  );
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).status()).toBe(409);
  await expect(editor.getByRole("alert")).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(
    "My unsaved Epic title",
  );
  const retained = z
    .object({ title: z.string(), description: z.string() })
    .parse(await (await page.request.get(epicPath)).json());
  expect(retained).toMatchObject({
    title: "Ship the outcome",
    description: "Another writer's Epic description.",
  });
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("link", { name: `${ticket.key} Deliver the member`, exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Deliver the member");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Ship the outcome", exact: true })).toBeVisible();
  const firstLink = page.getByRole("link", {
    name: `${ticket.key} Deliver the member`,
    exact: true,
  });
  const secondLink = page.getByRole("link", {
    name: `${second.key} Review the second member`,
    exact: true,
  });
  await secondLink.click();
  await expect(page.getByRole("dialog")).toContainText("Review the second member");
  await page.keyboard.press("Escape");
  await expect(secondLink).toBeFocused();
  await page.screenshot({
    path: test.info().outputPath("epic-member-focus.png"),
    animations: "disabled",
  });
  await firstLink.click();
  await expect(page.getByRole("dialog")).toContainText("Deliver the member");
  await page.keyboard.press("j");
  await expect(page.getByRole("dialog")).toContainText("Review the second member");
  await page.keyboard.press("Escape");
  await expect(secondLink).toBeFocused();
  await firstLink.click();
  await expect(page.getByRole("dialog")).toContainText("Deliver the member");
  await page.keyboard.press("Escape");
  await expect(firstLink).toBeFocused();
  await page.goto(`/projects/${project.id}`);
  await expect(page.locator(".ticket-row")).toHaveCount(2);
  await expect(page.locator(".ticket-row")).toContainText([
    "Deliver the member",
    "Review the second member",
  ]);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  await page.getByRole("link", { name: "Open epic Ship the outcome", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Ship the outcome", exact: true })).toBeVisible();
});

test("the selection toolbar adds and removes an Epic without touching each ticket's others", async ({
  page,
}) => {
  await signIn(page);
  const project = projectSchema.pick({ id: true, workspaceId: true }).parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "EPICBULK", name: "Epic selection" },
      })
    ).json(),
  );
  const newEpic = async (title: string) =>
    z.object({ id: z.uuid() }).parse(
      await (
        await page.request.post(`/api/v1/workspaces/${project.workspaceId}/epics`, {
          data: { title },
        })
      ).json(),
    ).id;
  const theirs = await newEpic("Selection first"),
    added = await newEpic("Selection second");
  for (const [title, epicIds] of [
    ["Holds one", [theirs]],
    ["Holds none", []],
  ] as const)
    await page.request.post(`/api/v1/projects/${project.id}/tickets`, { data: { title, epicIds } });
  const memberships = async () =>
    Object.fromEntries(
      z
        .object({ items: z.array(z.object({ title: z.string(), epicIds: z.array(z.string()) })) })
        .parse(await (await page.request.get(`/api/v1/projects/${project.id}/tickets`)).json())
        .items.map((ticket) => [ticket.title, ticket.epicIds]),
    );
  await page.goto(`/projects/${project.id}`);
  const toolbar = page.getByRole("region", { name: "Selected tickets", exact: true }),
    epics = toolbar.getByRole("combobox", { name: "Epic", exact: true }),
    option = (name: string) => page.getByRole("option", { name, exact: true });
  const selectAll = () =>
    page.getByRole("checkbox", { name: "Select all displayed tickets" }).click();
  await selectAll();
  await epics.click();
  await expect(option("Selection first")).toHaveAttribute("aria-checked", "mixed");
  await option("Selection second").click();
  await page.keyboard.press("Escape");
  await expect(toolbar).toHaveCount(0);
  expect(await memberships()).toEqual({ "Holds one": [theirs, added], "Holds none": [added] });
  await selectAll();
  await epics.click();
  await option("Selection second").click();
  await page.keyboard.press("Escape");
  await expect(toolbar).toHaveCount(0);
  expect(await memberships()).toEqual({ "Holds one": [theirs], "Holds none": [] });
});

test("an Epic's workspace labels are chosen in the editor and on its page, and the list filters by label and project", async ({
  page,
}) => {
  await signIn(page);
  const project = projectSchema.pick({ id: true, workspaceId: true }).parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "EPICLABEL", name: "Epic labelling" },
      })
    ).json(),
  );
  const base = `/api/v1/workspaces/${project.workspaceId}`;
  for (const [name, color] of [
    ["Epic web", "blue"],
    ["Epic relay", "red"],
  ])
    expect((await page.request.post(`${base}/labels`, { data: { name, color } })).ok()).toBe(true);
  // Holds a ticket of the project but no label.
  const plain = z
    .object({ id: z.uuid() })
    .parse(
      await (await page.request.post(`${base}/epics`, { data: { title: "Unlabelled" } })).json(),
    );
  await page.request.post(`/api/v1/projects/${project.id}/tickets`, {
    data: { title: "Member", epicIds: [plain.id] },
  });
  const option = (name: string) => page.getByRole("option", { name, exact: true }),
    row = (title: string) => page.getByRole("listitem").filter({ hasText: title });

  await page.goto(`/workspaces/${project.workspaceId}/epics`);
  await page.getByRole("button", { name: "New epic", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Title", { exact: true }).fill("Labelled outcome");
  await editor.getByRole("button", { name: "Choose labels", exact: true }).click();
  await option("Epic web").click();
  await editor.getByRole("button", { name: "New epic", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Labelled outcome", exact: true })).toBeVisible();

  const labels = page.getByRole("button", { name: /^Edit labels/ });
  await expect(labels).toHaveAccessibleName("Edit labels: Epic web");
  await labels.click();
  await page.getByRole("button", { name: "Choose labels", exact: true }).click();
  await option("Epic relay").click();
  await expect(labels).toContainText("Epic relay");
  await page.reload();
  await expect(labels).toHaveAccessibleName(/Epic web.*Epic relay/);
  await labels.click();
  await page.getByRole("button", { name: "Remove labels Epic web", exact: true }).click();
  await expect(labels).toHaveAccessibleName("Edit labels: Epic relay");

  await page.goto(`/workspaces/${project.workspaceId}/epics`);
  await expect(
    row("Labelled outcome").locator('[data-label-color="red"]', { hasText: "Epic relay" }),
  ).toBeVisible();
  await expect(row("Unlabelled")).toContainText("Epic labelling");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await choose(page, "Label", "Epic relay");
  await expect(row("Unlabelled")).toHaveCount(0);
  await expect(page).toHaveURL(/label=/);
  // The address carries the filter through a reload, and its chip removes it.
  await page.reload();
  await expect(row("Labelled outcome")).toBeVisible();
  await expect(row("Unlabelled")).toHaveCount(0);
  await page.getByRole("button", { name: /^Label:\s*Epic relay$/ }).click();
  await expect(row("Unlabelled")).toBeVisible();
  await expect(page).not.toHaveURL(/label=/);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await choose(page, "Project", "Epic labelling");
  await expect(row("Labelled outcome")).toHaveCount(0);
  await expect(row("Unlabelled")).toBeVisible();
});

test("the Epics list keeps its actions together, wraps its chips and counts hidden labels on a closed foldable", async ({
  page,
}) => {
  await signIn(page);
  const { workspaceId } = projectSchema.pick({ workspaceId: true }).parse(
    await (
      await page.request.post("/api/v1/projects", {
        data: { key: "EPICNARROW", name: "Narrow epics" },
      })
    ).json(),
  );
  const base = `/api/v1/workspaces/${workspaceId}`,
    labels = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map(
      (name) => `narrow-${name}`,
    );
  for (const name of labels)
    expect(
      (await page.request.post(`${base}/labels`, { data: { name, color: "blue" } })).ok(),
    ).toBe(true);
  await page.request.post(`${base}/epics`, { data: { title: "Many labels", labels } });

  await page.setViewportSize({ width: 382, height: 580 });
  await page.goto(
    `/workspaces/${workspaceId}/epics?label=${encodeURIComponent(JSON.stringify(labels))}`,
  );
  await expect(page.getByRole("button", { name: /^Label:.*narrow-foxtrot$/ })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  // Two of the six labels show.
  await expect(
    page.getByRole("listitem").filter({ hasText: "Many labels" }).locator(".ticket-tags-overflow"),
  ).toHaveText("+4", { useInnerText: true });
  const filters = await page.getByRole("button", { name: /^Filters/ }).boundingBox(),
    create = await page.getByRole("button", { name: "New epic", exact: true }).boundingBox();
  if (!filters || !create) throw new Error("The header actions have no box");
  expect(create.x - (filters.x + filters.width)).toBeLessThan(filters.width);
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parseQuery } from "./search.ts";
import { createFixture, holdTicketRow } from "./test-fixture.ts";
import { drizzle } from "drizzle-orm/node-postgres";
import * as authSchema from "./auth-schema.ts";
import { user } from "./auth-schema.ts";
import { notifications, subscriptions, tickets as ticketTable } from "./schema.ts";
import { createDomain, requireRow, type Actor, type Domain } from "./domain.ts";
import {
  eligibilityCategories,
  eligibilityFilters,
  relationReference,
  relationChoices,
  type EligibilityFilter,
  type Project,
} from "@kanvil/contracts";

const sorted = (...rows: { id: string }[]) => rows.map((row) => row.id).toSorted();
describe("ticket operations on PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createFixture>>,
    domain: Domain,
    owner: Actor,
    writer: Actor,
    outsider: Actor,
    project: Project;
  beforeAll(async () => {
    fixture = await createFixture();
    domain = createDomain(fixture.database);
    const people = await Promise.all(
      ["Owner", "Writer", "Outsider"].map((name) =>
        fixture.auth.api.createUser({
          body: {
            name,
            email: `${name.toLowerCase()}@example.test`,
            password: "Isolated fixture password 42!",
            role: "user",
          },
        }),
      ),
    );
    owner = await domain.actor(people[0]!.user.id);
    writer = await domain.actor(people[1]!.user.id);
    outsider = await domain.actor(people[2]!.user.id);
  });
  afterAll(async () => {
    await fixture?.close();
  });
  beforeEach(async () => {
    project = await domain.execute(
      "create_project",
      { key: `K${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Isolated project" },
      owner,
    );
  });
  const ticket = (title = "A deliverable ticket") =>
    domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title,
        description: "Implement the described behavior.",
        acceptanceCriteria: "The regression is covered and checks pass.",
        difficulty: "med",
        automationReady: true,
      },
      owner,
    );
  it("lists all project labels with archive-aware counts and sorts labels before pagination", async () => {
    const rows = [];
    for (const [title, labels] of [
      ["Zebra", ["zeta"]],
      ["Two labels", ["beta", "alpha"]],
      ["Capital", ["ALPHA"]],
      ["Unlabelled", []],
      ["Literal punctuation", ["red,blue", "O'Reilly"]],
    ] as const)
      rows.push(
        await domain.execute("create_ticket", { projectId: project.id, title, labels }, owner),
      );
    const labels = await domain.execute("list_ticket_labels", { projectId: project.id }, owner);
    expect(labels).toEqual([
      { name: "ALPHA", count: 1 },
      { name: "alpha", count: 1 },
      { name: "beta", count: 1 },
      { name: "O'Reilly", count: 1 },
      { name: "red,blue", count: 1 },
      { name: "zeta", count: 1 },
    ]);
    expect(
      (
        await domain.execute(
          "list_tickets",
          { projectId: project.id, sort: "labels", limit: 2, offset: 1 },
          owner,
        )
      ).items.map((t) => t.id),
    ).toEqual([rows[2]!.id, rows[4]!.id]);
    const all = await domain.execute(
      "list_tickets",
      { projectId: project.id, sort: "labels" },
      owner,
    );
    expect(all.items.at(-1)?.id).toBe(rows[3]!.id);
    expect(
      (
        await domain.execute("list_tickets", { projectId: project.id, label: "O'Reilly" }, owner)
      ).items.map((t) => t.id),
    ).toEqual([rows[4]!.id]);
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: rows[0]!.id,
        expectedVersion: 1,
        changes: { archived: true },
      },
      owner,
    );
    expect(
      (await domain.execute("list_ticket_labels", { projectId: project.id }, owner)).some(
        (l) => l.name === "zeta",
      ),
    ).toBe(false);
    expect(
      await domain.execute(
        "list_ticket_labels",
        { projectId: project.id, archived: "only" },
        owner,
      ),
    ).toEqual([{ name: "zeta", count: 1 }]);
    expect(
      (
        await domain.execute(
          "list_ticket_labels",
          { projectId: project.id, archived: "include" },
          owner,
        )
      ).find((l) => l.name === "zeta")?.count,
    ).toBe(1);
    await expect(
      domain.execute("list_ticket_labels", { projectId: project.id }, outsider),
    ).rejects.toMatchObject({ status: 404 });
  });
  it("manages label colors and atomically renames and deletes ticket and saved-view references", async () => {
    const first = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Active labelled ticket", labels: ["bug", "keep"] },
      owner,
    );
    const archived = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Archived labelled ticket", labels: ["bug"] },
      owner,
    );
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: archived.id,
        expectedVersion: 1,
        changes: { archived: true },
      },
      owner,
    );
    const catalog = await domain.execute("list_project_labels", { projectId: project.id }, owner);
    const bug = catalog.find((label) => label.name === "bug")!;
    expect(bug).toMatchObject({ color: "gray", count: 2, version: 1 });
    const unused = await domain.execute(
      "create_project_label",
      { projectId: project.id, name: "planned", color: "purple" },
      owner,
    );
    expect(
      (await domain.execute("list_project_labels", { projectId: project.id }, owner)).find(
        (label) => label.id === unused.id,
      ),
    ).toMatchObject({ color: "purple", count: 0 });
    await domain.execute(
      "save_view",
      { projectId: project.id, name: "Bug work", filters: { label: "bug", priority: "high" } },
      owner,
    );
    const cursor = (await domain.snapshot(owner, project.id)).cursor;
    const recolored = await domain.execute(
      "update_project_label",
      { projectId: project.id, labelId: bug.id, expectedVersion: 1, name: "bug", color: "red" },
      owner,
    );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: first.id }, owner))
        .ticket.version,
    ).toBe(1);
    const renamed = await domain.execute(
      "update_project_label",
      {
        projectId: project.id,
        labelId: bug.id,
        expectedVersion: recolored.version,
        name: "defect, server",
        color: "orange",
      },
      owner,
    );
    expect(renamed).toMatchObject({
      id: bug.id,
      name: "defect, server",
      color: "orange",
      version: 3,
    });
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: first.id }, owner))
        .ticket,
    ).toMatchObject({ labels: ["defect, server", "keep"], version: 2 });
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: archived.id }, owner))
        .ticket,
    ).toMatchObject({ labels: ["defect, server"], archived: true, version: 3 });
    expect(
      (await domain.execute("list_views", { projectId: project.id }, owner))[0]?.filters,
    ).toMatchObject({ label: ["defect, server"], priority: "high" });
    expect(
      (
        await domain.execute(
          "list_tickets",
          { projectId: project.id, label: "defect, server" },
          owner,
        )
      ).total,
    ).toBe(1);
    await expect(
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: first.id,
          expectedVersion: 1,
          changes: { labels: ["bug"] },
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    await expect(
      domain.execute(
        "update_project_label",
        {
          projectId: project.id,
          labelId: bug.id,
          expectedVersion: 1,
          name: "stale",
          color: "blue",
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    await expect(
      domain.execute(
        "update_project_label",
        {
          projectId: project.id,
          labelId: bug.id,
          expectedVersion: renamed.version,
          name: "planned",
          color: "blue",
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "duplicate_label" });
    await domain.execute(
      "delete_project_label",
      { projectId: project.id, labelId: bug.id, expectedVersion: renamed.version },
      owner,
    );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: first.id }, owner))
        .ticket.labels,
    ).toEqual(["keep"]);
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: archived.id }, owner))
        .ticket.labels,
    ).toEqual([]);
    expect(
      (await domain.execute("list_views", { projectId: project.id }, owner))[0]?.filters,
    ).not.toHaveProperty("label");
    expect(
      (await domain.execute("list_views", { projectId: project.id }, owner))[0]?.filters.priority,
    ).toBe("high");
    const events = (await domain.readEvents(owner, BigInt(cursor), project.id)).items;
    expect(events.filter((event) => event.type === "ticket.updated")).toHaveLength(4);
    expect(
      events.filter((event) => event.type.startsWith("label.")).map((event) => event.type),
    ).toEqual(["label.updated", "label.updated", "label.deleted"]);
  });
  it("renames labels inside saved list, exclusion, and legacy single-value filters", async () => {
    const alpha = await domain.execute(
      "create_project_label",
      { projectId: project.id, name: "alpha" },
      owner,
    );
    await domain.execute(
      "save_view",
      { projectId: project.id, name: "Lists", filters: { label: ["alpha"], labelNot: ["beta"] } },
      owner,
    );
    await fixture.database.pool.query(
      `INSERT INTO saved_views (project_id, user_id, name, filters) VALUES ($1, $2, 'Legacy', $3)`,
      [project.id, owner.id, JSON.stringify({ label: "alpha", status: "todo" })],
    );
    await domain.execute(
      "update_project_label",
      { projectId: project.id, labelId: alpha.id, expectedVersion: 1, name: "beta", color: "gray" },
      owner,
    );
    const saved = await domain.execute("list_views", { projectId: project.id }, owner);
    expect(saved.find((view) => view.name === "Legacy")?.filters).toMatchObject({
      label: ["beta"],
      status: "todo",
    });
    // The included label wins when a rename lands on a name the view excluded.
    const lists = saved.find((view) => view.name === "Lists")?.filters;
    expect(lists).toMatchObject({ label: ["beta"] });
    expect(lists).not.toHaveProperty("labelNot");
  });
  it("keeps custom label colors in a site-wide palette until removed", async () => {
    const label = await domain.execute(
      "create_project_label",
      { projectId: project.id, name: "Brand", color: "#1E90FF" },
      owner,
    );
    expect(label.color).toBe("#1e90ff");
    expect(
      (await domain.execute("list_label_colors", {}, outsider)).map((entry) => entry.value),
    ).toContain("#1e90ff");
    await expect(
      domain.execute(
        "create_project_label",
        { projectId: project.id, name: "Bad", color: "blueish" },
        owner,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await expect(
      domain.execute("remove_label_color", { value: "#1e90ff" }, writer),
    ).rejects.toMatchObject({ status: 403 });
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    await domain.execute("remove_label_color", { value: "#1e90ff" }, owner);
    expect(
      (await domain.execute("list_label_colors", {}, owner)).map((entry) => entry.value),
    ).not.toContain("#1e90ff");
    expect(
      (await domain.readEvents(owner, cursor, project.id)).items.map((event) => [
        event.type,
        event.data.value,
      ]),
    ).toEqual([["label.color_removed", "#1e90ff"]]);
    expect(
      (await domain.execute("list_project_labels", { projectId: project.id }, owner)).find(
        (entry) => entry.id === label.id,
      )?.color,
    ).toBe("#1e90ff");
  });
  it("enforces label administration, project isolation, and idempotent creation", async () => {
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const requestId = crypto.randomUUID();
    const input = { projectId: project.id, name: "Shared name", color: "green", requestId };
    const label = await domain.execute("create_project_label", input, owner);
    expect(await domain.execute("create_project_label", input, owner)).toEqual(label);
    await expect(
      domain.execute("create_project_label", { projectId: project.id, name: "Shared name" }, owner),
    ).rejects.toMatchObject({ code: "duplicate_label" });
    expect(
      await domain.execute("list_project_labels", { projectId: project.id }, writer),
    ).toHaveLength(1);
    await expect(
      domain.execute("create_project_label", { projectId: project.id, name: "Denied" }, writer),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      domain.execute(
        "update_project_label",
        {
          projectId: project.id,
          labelId: label.id,
          expectedVersion: 1,
          name: "Denied",
          color: "red",
        },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      domain.execute(
        "delete_project_label",
        { projectId: project.id, labelId: label.id, expectedVersion: 1 },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      domain.execute("list_project_labels", { projectId: project.id }, outsider),
    ).rejects.toMatchObject({ status: 404 });
    const other = await domain.execute(
      "create_project",
      { key: `L${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Other label project" },
      owner,
    );
    await expect(
      domain.execute(
        "delete_project_label",
        { projectId: other.id, labelId: label.id, expectedVersion: 1 },
        owner,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Agent freeform label", labels: ["new from agent"] },
      writer,
    );
    expect(
      (await domain.execute("list_project_labels", { projectId: project.id }, owner)).find(
        (item) => item.name === "new from agent",
      ),
    ).toMatchObject({ color: "gray", count: 1 });
  });
  it("lists the tickets linked to a ticket in either direction", async () => {
    const current = await ticket("Linked hub"),
      blocker = await ticket("Blocks the hub"),
      peer = await ticket("Related to the hub"),
      unrelated = await ticket("Not linked");
    for (const [ticketId, targetId, type] of [
      [blocker.id, current.id, "blocks"],
      [current.id, peer.id, "related"],
    ] as const)
      await domain.execute(
        "add_relation",
        { projectId: project.id, ticketId, targetId, type },
        owner,
      );
    const linked = await domain.execute(
      "list_tickets",
      { projectId: project.id, relatedTo: current.key, archived: "include", sort: "number" },
      owner,
    );
    expect(linked.items.map((item) => item.id)).toEqual([blocker.id, peer.id]);
    expect(linked.items.map((item) => item.id)).not.toContain(unrelated.id);
  });
  it("normalizes incoming relationships, preserves inverse wording, and enforces blockers", async () => {
    const current = await ticket("Current work"),
      other = await ticket("Selected work");
    for (const choice of relationChoices) {
      const relation = await domain.execute(
        "add_relation",
        {
          projectId: project.id,
          ticketId: current.id,
          targetId: other.id,
          type: choice.type,
          direction: choice.direction,
        },
        owner,
      );
      expect(relationReference(relation, current.id).label).toBe(choice.label);
      if (choice.type !== "related")
        expect(relation.sourceId).toBe(choice.direction === "incoming" ? other.id : current.id);
      await domain.execute(
        "remove_relation",
        { projectId: project.id, relationId: relation.id },
        owner,
      );
    }
    const incoming = await domain.execute(
      "add_relation",
      {
        projectId: project.id,
        ticketId: current.id,
        targetId: other.id,
        type: "blocks",
        direction: "incoming",
      },
      owner,
    );
    const outgoing = await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: other.id, targetId: current.id, type: "blocks" },
      owner,
    );
    expect(outgoing.id).toBe(incoming.id);
    for (const ticketId of [current.id, other.id]) {
      const activity = await domain.execute(
        "list_activity",
        { projectId: project.id, ticketId },
        owner,
      );
      expect(activity.items).toContainEqual(expect.objectContaining({ type: "relation.added" }));
    }
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, owner))
        .readiness.reasons,
    ).toContainEqual(expect.objectContaining({ code: "dependency", ticketId: other.id }));
    await expect(
      domain.execute(
        "add_relation",
        {
          projectId: project.id,
          ticketId: other.id,
          targetId: current.id,
          type: "blocks",
          direction: "incoming",
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "dependency_cycle" });
    await domain.execute(
      "remove_relation",
      { projectId: project.id, relationId: incoming.id },
      owner,
    );
    await domain.execute(
      "add_relation",
      {
        projectId: project.id,
        ticketId: current.id,
        targetId: other.id,
        type: "causes",
        direction: "incoming",
      },
      owner,
    );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, owner))
        .readiness.ready,
    ).toBe(true);
  });
  it("deduplicates retried writes and rejects reuse for different work", async () => {
    const blocker = await ticket("Prerequisite"),
      requestId = crypto.randomUUID(),
      input = { projectId: project.id, title: "Retry me", requestId, blockedBy: [blocker.key] };
    const first = await domain.execute("create_ticket", input, owner),
      second = await domain.execute("create_ticket", input, owner);
    expect(first).toEqual(second);
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(2);
    expect(
      await domain.execute("list_relations", { projectId: project.id, ticketId: first.id }, owner),
    ).toHaveLength(1);
    expect(
      (
        await domain.execute("list_activity", { projectId: project.id, ticketId: first.id }, owner)
      ).items
        .map((event) => event.type)
        .toSorted(),
    ).toEqual(["relation.added", "ticket.created"]);
    await expect(
      domain.execute("create_ticket", { ...input, title: "Different work" }, owner),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await ticket("Next ticket")).number).toBe(3);
  });
  it("arbitrates concurrent retries and conflicting reuse of a receipt across projects", async () => {
    const other = await otherProject();
    const input = { projectId: project.id, title: "Only once", requestId: crypto.randomUUID() };
    const create = (projectId: string, requestId: string) =>
      domain.execute("create_ticket", { ...input, projectId, requestId }, owner);
    const [first, again] = await Promise.all([
      create(project.id, input.requestId),
      create(project.id, input.requestId),
    ]);
    expect(first.id).toBe(again.id);
    const shared = crypto.randomUUID();
    const race = await Promise.allSettled([
      create(project.id, shared),
      create(other.id, shared.toUpperCase()),
    ]);
    expect(race.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "idempotency_conflict" } },
    ]);
    const totals = await Promise.all(
      [project, other].map((item) => domain.execute("list_tickets", { projectId: item.id }, owner)),
    );
    expect(totals[0]!.total + totals[1]!.total).toBe(2);
  });
  it("duplicates requirements and properties once per request and resets ownership", async () => {
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const parent = await ticket("Parent");
    const created = await domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title: "x".repeat(500),
        description: "Copied description",
        acceptanceCriteria: "Copied criteria",
        priority: "high",
        kind: "bug",
        difficulty: "high",
        dueAt: "2030-01-01T00:00:00.000Z",
        labels: ["web"],
        scopes: ["server"],
        assigneeId: writer.id,
        parentId: parent.id,
        automationReady: true,
      },
      owner,
    );
    await domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: created.id, body: "Not copied" },
      owner,
    );
    const worker = await domain.actor(owner.id, { ownerId: "worker", scopes: ["read", "claim"] });
    await domain.execute(
      "claim_ticket",
      { projectId: project.id, ticketId: created.id, workerId: "w1", expectedVersion: 1 },
      worker,
    );
    await ticket("Child").then((child) =>
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: child.id,
          expectedVersion: child.version,
          changes: { parentId: created.id },
        },
        owner,
      ),
    );
    const requestId = crypto.randomUUID(),
      input = { projectId: project.id, ticketId: created.key, requestId };
    const copy = await domain.execute("duplicate_ticket", input, writer);
    expect(await domain.execute("duplicate_ticket", input, writer)).toEqual(copy);
    expect(copy).toMatchObject({
      title: `${"x".repeat(493)} (copy)`,
      description: "Copied description",
      acceptanceCriteria: "Copied criteria",
      status: "todo",
      priority: "high",
      kind: "bug",
      difficulty: "high",
      dueAt: "2030-01-01T00:00:00.000Z",
      labels: ["web"],
      scopes: ["server"],
      assigneeId: writer.id,
      parentId: parent.id,
      automationReady: false,
      claimRequired: false,
      archived: false,
      createdBy: writer.id,
      version: 1,
    });
    expect(copy.key).not.toBe(created.key);
    const read = await domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: copy.id },
      owner,
    );
    expect(read.claim).toBeNull();
    for (const [operation, filter] of [
      ["list_comments", { ticketId: copy.id }],
      ["list_tickets", { parentId: copy.id }],
    ] as const)
      expect(
        (await domain.execute(operation, { projectId: project.id, ...filter }, owner)).total,
      ).toBe(0);
    expect(
      await domain.execute("list_relations", { projectId: project.id, ticketId: copy.id }, owner),
    ).toEqual([
      expect.objectContaining({ sourceId: copy.id, targetId: created.id, type: "clones" }),
    ]);
    const activity = await domain.execute(
      "list_activity",
      { projectId: project.id, ticketId: copy.id },
      owner,
    );
    expect(activity.items.filter((event) => event.type === "ticket.created")).toEqual([
      expect.objectContaining({
        actorId: writer.id,
        data: expect.objectContaining({ duplicateOf: created.id }),
      }),
    ]);
    const second = await domain.execute(
      "duplicate_ticket",
      { ...input, requestId: crypto.randomUUID() },
      writer,
    );
    expect(second.id).not.toBe(copy.id);
    // Workspace membership keeps the assignee; a former member is not assigned to new copies.
    const assigneeOfCopy = async () =>
      (
        await domain.execute(
          "duplicate_ticket",
          { projectId: project.id, ticketId: copy.id },
          owner,
        )
      ).assigneeId;
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: null },
      owner,
    );
    await domain.execute(
      "update_project",
      {
        projectId: project.id,
        expectedVersion: project.version,
        name: project.name,
        description: project.description,
        visibility: "workspace",
      },
      owner,
    );
    const membership = { workspaceId: project.workspaceId, email: "writer@example.test" };
    await domain.execute("set_workspace_member", { ...membership, role: "writer" }, owner);
    expect(await assigneeOfCopy()).toBe(writer.id);
    await domain.execute("set_workspace_member", { ...membership, role: null }, owner);
    expect(await assigneeOfCopy()).toBeNull();
    const total = (await domain.execute("list_tickets", { projectId: project.id }, owner)).total;
    const readOnly = await domain.actor(owner.id, { ownerId: "reader", scopes: ["read"] });
    await expect(
      domain.execute("duplicate_ticket", { projectId: project.id, ticketId: copy.id }, readOnly),
    ).rejects.toMatchObject({ code: "insufficient_scope" });
    await expect(
      domain.execute("duplicate_ticket", { projectId: project.id, ticketId: copy.id }, outsider),
    ).rejects.toMatchObject({ status: 404 });
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(
      total,
    );
  });
  const manual = async (filter: { status?: "todo" | "in_review"; label?: string } = {}) =>
    (
      await domain.execute(
        "list_tickets",
        { projectId: project.id, sort: "manual", ...filter },
        owner,
      )
    ).items.map((row) => row.title);
  const move = async (
    title: string,
    placement: { before?: string; after?: string; status?: "todo" | "in_review" },
    actor = owner,
  ) => {
    const rows = (
      await domain.execute("list_tickets", { projectId: project.id, sort: "manual" }, owner)
    ).items;
    const find = (name?: string) => rows.find((row) => row.title === name);
    const current = requireRow(find(title));
    return domain.execute(
      "move_ticket",
      {
        projectId: project.id,
        ticketId: current.key,
        expectedVersion: current.version,
        ...(placement.before && { before: requireRow(find(placement.before)).id }),
        ...(placement.after && { after: requireRow(find(placement.after)).id }),
        ...(placement.status && { status: placement.status }),
      },
      actor,
    );
  };
  const createTitled = async (...titles: string[]) => {
    for (const title of titles)
      await domain.execute(
        "create_ticket",
        { projectId: project.id, title, labels: title.startsWith("x") ? ["x"] : [] },
        owner,
      );
  };
  it("manual order: places tickets next to a neighbor and changes status in the same versioned write", async () => {
    await createTitled("A", "B", "C", "D");
    expect(await manual()).toEqual(["A", "B", "C", "D"]);
    await move("D", { before: "A" });
    expect(await manual()).toEqual(["D", "A", "B", "C"]);
    await move("D", { after: "C" });
    expect(await manual()).toEqual(["A", "B", "C", "D"]);
    const moved = await move("C", { status: "in_review", before: "A" });
    expect(moved).toMatchObject({ status: "in_review", version: 2 });
    expect(await manual({ status: "todo" })).toEqual(["A", "B", "D"]);
    expect(await manual({ status: "in_review" })).toEqual(["C"]);
    const events = (
      await domain.execute("list_activity", { projectId: project.id, ticketId: moved.id }, owner)
    ).items.filter((event) => event.type === "ticket.updated");
    expect(events.map((event) => event.data.changedFields)).toEqual([
      ["status", "stateId", "position"],
    ]);
    // Computed sorts ignore the manual order.
    expect(
      (
        await domain.execute("list_tickets", { projectId: project.id, sort: "number" }, owner)
      ).items.map((row) => row.title),
    ).toEqual(["A", "B", "C", "D"]);
    await expect(
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: moved.id, expectedVersion: 1, after: moved.id },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    await expect(move("A", { after: "A" })).rejects.toMatchObject({ status: 400 });
    await expect(
      domain.execute(
        "move_ticket",
        {
          projectId: project.id,
          ticketId: moved.id,
          expectedVersion: 2,
          before: "A",
          after: "B",
        },
        owner,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
  });
  it("manual order: moves within a filtered subset without reordering hidden tickets", async () => {
    await createTitled("x1", "hidden1", "x2", "hidden2", "x3");
    await move("x3", { before: "x1" });
    expect(await manual({ label: "x" })).toEqual(["x3", "x1", "x2"]);
    await move("x1", { after: "x2" });
    expect(await manual({ label: "x" })).toEqual(["x3", "x2", "x1"]);
    expect(await manual()).toEqual(["x3", "hidden1", "x2", "x1", "hidden2"]);
  });
  it("manual order: renumbers only when neighbors leave no room and keeps every relative order", async () => {
    await createTitled("A", "B", "C", "D");
    // Each move halves the gap before B, so the scope is renumbered along the way.
    for (let round = 0; round < 12; round++) {
      await move(round % 2 ? "C" : "D", { before: "B" });
      await move(round % 2 ? "D" : "C", { after: "A" });
    }
    const order = await manual();
    expect(order).toHaveLength(4);
    expect(order.toSorted()).toEqual(["A", "B", "C", "D"]);
    expect(order.at(0)).toBe("A");
    expect(order.at(-1)).toBe("B");
    await move("B", { before: "A" });
    expect((await manual()).slice(0, 2)).toEqual(["B", "A"]);
  });
  it("manual order: rejects stale or foreign anchors and replays retries without moving twice", async () => {
    await createTitled("A", "B", "C");
    const [a, , c] = (
      await domain.execute("list_tickets", { projectId: project.id, sort: "manual" }, owner)
    ).items;
    await domain.execute(
      "delete_ticket",
      { projectId: project.id, ticketId: requireRow(a).id, expectedVersion: 1 },
      owner,
    );
    await expect(move("C", { before: "B" }).then(() => manual())).resolves.toEqual(["C", "B"]);
    await expect(
      domain.execute(
        "move_ticket",
        {
          projectId: project.id,
          ticketId: requireRow(c).id,
          expectedVersion: 2,
          after: requireRow(a).id,
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    const other = await domain.execute(
      "create_project",
      { key: `K${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Other project" },
      owner,
    );
    const foreign = await domain.execute(
      "create_ticket",
      { projectId: other.id, title: "Elsewhere" },
      owner,
    );
    await expect(
      domain.execute(
        "move_ticket",
        {
          projectId: project.id,
          ticketId: requireRow(c).id,
          expectedVersion: 2,
          after: foreign.id,
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await manual()).toEqual(["C", "B"]);
    const rows = (
      await domain.execute("list_tickets", { projectId: project.id, sort: "manual" }, owner)
    ).items;
    const retry = {
      projectId: project.id,
      ticketId: requireRow(rows[0]).id,
      expectedVersion: requireRow(rows[0]).version,
      after: requireRow(rows[1]).id,
      requestId: crypto.randomUUID(),
    };
    const first = await domain.execute("move_ticket", retry, owner);
    expect(await domain.execute("move_ticket", retry, owner)).toEqual(first);
    expect(await manual()).toEqual(["B", "C"]);
  });
  it("manual order: serializes concurrent moves without duplicating or dropping tickets", async () => {
    await createTitled("A", "B", "C", "D", "E");
    const rows = (
      await domain.execute("list_tickets", { projectId: project.id, sort: "manual" }, owner)
    ).items;
    const [a, b, c, d, e] = rows.map((row) => requireRow(row));
    const outcomes = await Promise.allSettled([
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: e!.id, expectedVersion: 1, before: a!.id },
        owner,
      ),
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: d!.id, expectedVersion: 1, before: a!.id },
        owner,
      ),
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: a!.id, expectedVersion: 1, after: c!.id },
        owner,
      ),
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: b!.id, expectedVersion: 1, after: e!.id },
        owner,
      ),
      domain.execute(
        "move_ticket",
        { projectId: project.id, ticketId: e!.id, expectedVersion: 1, after: d!.id },
        owner,
      ),
    ]);
    // The two moves of E share a version, so exactly one of them wins.
    expect(
      outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : [])),
    ).toEqual([expect.objectContaining({ code: "version_conflict" })]);
    const order = await manual();
    expect(order.toSorted()).toEqual(["A", "B", "C", "D", "E"]);
  });
  it("manual order: lets only writers move tickets and keeps pure reorders out of follower inboxes", async () => {
    await createTitled("A", "B");
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    await expect(move("B", { before: "A" }, writer)).rejects.toMatchObject({ status: 403 });
    await expect(move("B", { before: "A" }, outsider)).rejects.toMatchObject({ status: 404 });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const inbox = async () =>
      (
        await fixture.database.db
          .select({ id: notifications.id })
          .from(notifications)
          .where(eq(notifications.userId, owner.id))
      ).length;
    const before = await inbox();
    await move("B", { before: "A" }, writer);
    expect(await inbox()).toBe(before);
    await move("B", { status: "in_review" }, writer);
    expect(await inbox()).toBe(before + 1);
    expect(await manual()).toEqual(["B", "A"]);
  });
  // Reserve project numbers and seed distinct prerequisites without hundreds of separate writes.
  const seedBlockers = async (count: number) => {
    const { rows } = await fixture.database.pool.query<{ key: string }>(
      `WITH batch AS (
         UPDATE projects SET next_number = next_number + $2 WHERE id = $1
         RETURNING id, key, next_number
       )
       INSERT INTO tickets (project_id, key, number, title, status, state_id, created_by)
       SELECT p.id, p.key || '-' || n, n, 'Prerequisite ' || n, s.category, s.id, $3
       FROM batch p JOIN workflow_states s ON s.project_id = p.id AND s.category = 'todo'
       CROSS JOIN generate_series(p.next_number - $2, p.next_number - 1) n
       RETURNING key`,
      [project.id, count, owner.id],
    );
    expect(rows).toHaveLength(count);
    return rows.map((row) => row.key);
  };
  it("creates a ticket with all 200 incoming blockers in one write", async () => {
    const blockedBy = await seedBlockers(200);
    const created = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Complete the Epic", blockedBy },
      owner,
    );
    const edges = await domain.execute(
      "list_relations",
      { projectId: project.id, ticketId: created.id },
      owner,
    );
    expect(edges.map((edge) => requireRow(edge.sourceKey)).toSorted()).toEqual(
      blockedBy.toSorted(),
    );
    expect(edges.every((edge) => edge.type === "blocks" && edge.targetId === created.id)).toBe(
      true,
    );
  });
  it("rejects 201 blockers with the limit and creates nothing", async () => {
    const blockedBy = await seedBlockers(201);
    await expect(
      domain.execute(
        "create_ticket",
        { projectId: project.id, title: "Too many blockers", blockedBy },
        owner,
      ),
    ).rejects.toMatchObject({
      issues: [
        {
          code: "too_big",
          path: ["blockedBy"],
          maximum: 200,
          message: expect.stringContaining("200"),
        },
      ],
    });
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(
      201,
    );
  });
  it("commits a ticket with its blockers so no reader or feed sees it unblocked first", async () => {
    const blocker = await ticket("Unfinished prerequisite"),
      cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    // Holding the blocker's row stalls the creation at its edge, after the ticket row is written.
    const holder = await holdTicketRow(fixture.database.pool, blocker.id);
    try {
      const pending = domain.execute(
        "create_ticket",
        {
          projectId: project.id,
          title: "Follow-up",
          description: "Implement the described behavior.",
          acceptanceCriteria: "The regression is covered and checks pass.",
          difficulty: "low",
          automationReady: true,
          blockedBy: [blocker.key],
        },
        owner,
      );
      await expect.poll(holder.blocked).toBe(1);
      expect(
        (await domain.execute("list_tickets", { projectId: project.id }, owner)).items,
      ).toEqual([expect.objectContaining({ id: blocker.id })]);
      expect(
        (await domain.execute("list_eligible_tickets", { projectId: project.id }, owner)).items.map(
          (item) => item.ticket.id,
        ),
      ).toEqual([blocker.id]);
      expect((await domain.readEvents(owner, cursor, project.id)).items).toEqual([]);
      await holder.release();
      const created = await pending;
      expect(
        (await domain.execute("get_ticket", { projectId: project.id, ticketId: created.id }, owner))
          .readiness,
      ).toMatchObject({ ready: false, reasons: [{ code: "dependency", ticketId: blocker.id }] });
      // The feed delivers the ticket and its edge as one consecutive batch.
      const delivered = (await domain.readEvents(owner, cursor, project.id)).items;
      expect(delivered.map((event) => [event.type, event.ticketId])).toEqual([
        ["ticket.created", created.id],
        ["relation.added", blocker.id],
        ["relation.added", created.id],
      ]);
      expect(delivered.map((event) => event.id - delivered[0]!.id)).toEqual([0n, 1n, 2n]);
    } finally {
      await holder.release();
    }
  });
  it("orders membership changes against a paused edit and checks the new role on retry", async () => {
    const setRole = (role: "reader" | "writer") =>
      domain.execute(
        "set_member",
        { projectId: project.id, email: "writer@example.test", role },
        owner,
      );
    await setRole("writer");
    const current = await ticket();
    const edit = (expectedVersion: number) =>
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: current.id,
          expectedVersion,
          changes: { title: "Edited" },
        },
        writer,
      );
    const held = await holdTicketRow(fixture.database.pool, current.id);
    const pending = edit(1);
    let demotion: Promise<unknown> | undefined;
    try {
      await expect.poll(held.blocked).toBe(1);
      demotion = setRole("reader");
      // An exclusive participant must queue behind the authorized edit before changing roles.
      await expect
        .poll(
          async () =>
            (
              await fixture.database.pool.query(
                "SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted",
              )
            ).rowCount,
        )
        .toBe(1);
    } finally {
      await held.release();
      await Promise.all([pending, demotion]);
    }
    await expect(edit(2)).rejects.toMatchObject({ code: "forbidden" });
    const inbox = await fixture.database.db
      .select({ userId: notifications.userId })
      .from(notifications)
      .where(eq(notifications.projectId, project.id));
    expect(inbox).toEqual([{ userId: owner.id }]);
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, owner))
        .ticket.version,
    ).toBe(2);
  });
  it("allows only one concurrent update to the same version", async () => {
    const current = await ticket();
    const outcomes = await Promise.allSettled(
      ["First edit", "Second edit"].map((title, index) =>
        domain.execute(
          "update_ticket",
          {
            projectId: index ? project.key : project.id,
            ticketId: current.id,
            expectedVersion: 1,
            changes: { title },
          },
          owner,
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    expect(failure?.status === "rejected" ? failure.reason : null).toMatchObject({
      code: "version_conflict",
    });
    const state = await domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: current.key },
      owner,
    );
    expect(state.ticket.version).toBe(2);
    expect(
      (
        await domain.execute(
          "list_activity",
          { projectId: project.id, ticketId: current.id },
          owner,
        )
      ).items.filter((event) => event.type === "ticket.updated"),
    ).toHaveLength(1);
  });
  it("lists children by parent key with pagination and returns readable relationship context", async () => {
    const parent = await ticket("Parent requirements"),
      peer = await ticket("Linked ticket with a complete title");
    const first = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "First child", parentId: parent.id },
      owner,
    );
    const second = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Archived child", parentId: parent.id },
      owner,
    );
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: second.id,
        expectedVersion: 1,
        changes: { archived: true },
      },
      owner,
    );
    const children = await domain.execute(
      "list_tickets",
      { projectId: project.id, parentId: parent.key, archived: "include", limit: 1, offset: 1 },
      owner,
    );
    expect(children.total).toBe(2);
    expect(children.items.map((row) => row.id)).toEqual([second.id]);
    expect(
      (
        await domain.execute("list_tickets", { projectId: project.id, parentId: parent.id }, owner)
      ).items.map((row) => row.id),
    ).toEqual([first.id]);
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: parent.id, targetId: peer.id, type: "related" },
      owner,
    );
    const related = await domain.execute(
      "list_relations",
      { projectId: project.id, ticketId: parent.id },
      owner,
    );
    expect(related).toHaveLength(1);
    expect(relationReference(related[0]!, parent.id)).toEqual({
      id: peer.id,
      projectId: project.id,
      restricted: false,
      label: "Related to",
      title: `${peer.key} · ${peer.title}`,
    });
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: parent.id, targetId: peer.id, type: "blocks" },
      owner,
    );
    const incoming = (
      await domain.execute("list_relations", { projectId: project.id, ticketId: peer.id }, owner)
    ).find((row) => row.type === "blocks");
    expect(relationReference(incoming!, peer.id)).toEqual({
      id: parent.id,
      projectId: project.id,
      restricted: false,
      label: "Is blocked by",
      title: `${parent.key} · ${parent.title}`,
    });
    const other = await domain.execute(
      "create_project",
      { key: `O${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Other project" },
      owner,
    );
    await expect(
      domain.execute("list_tickets", { projectId: other.id, parentId: parent.id }, owner),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("rolls back an entire bulk edit when one ticket changed", async () => {
    const first = await ticket(),
      second = await ticket("Second ticket");
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: second.id,
        expectedVersion: 1,
        changes: { title: "Changed" },
      },
      owner,
    );
    await expect(
      domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          tickets: [
            { ticketId: first.id, expectedVersion: 1 },
            { ticketId: second.id, expectedVersion: 1 },
          ],
          changes: { priority: "urgent" },
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: first.id }, owner))
        .ticket,
    ).toMatchObject({ version: 1, priority: "medium" });
  });
  it("publishes bulk edits as one consecutive batch of per-ticket events", async () => {
    const first = await ticket("Batch one"),
      second = await ticket("Batch two");
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const rows = await domain.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        tickets: [
          { ticketId: first.id, expectedVersion: first.version },
          { ticketId: second.id, expectedVersion: second.version },
        ],
        changes: { priority: "urgent" },
      },
      owner,
    );
    expect(rows.map((row) => row.priority)).toEqual(["urgent", "urgent"]);
    const events = (await domain.readEvents(owner, cursor, project.id)).items;
    expect(events.map((event) => [event.type, event.ticketId])).toEqual([
      ["ticket.updated", first.id],
      ["ticket.updated", second.id],
    ]);
    expect(events[1]!.id - events[0]!.id).toBe(1n);
    expect(events.map((event) => event.data.key)).toEqual([first.key, second.key]);
  });
  it("bulk-edits a worker's claimed tickets with each claim and rejects any ownership gap whole", async () => {
    const first = await ticket("Claimed one"),
      second = await ticket("Claimed two"),
      free = await ticket("Never claimed");
    const scopes = ["read", "write", "claim"] as const;
    const worker = await domain.actor(owner.id, { ownerId: "bulk-worker", scopes: [...scopes] });
    const other = await domain.actor(owner.id, { ownerId: "other-worker", scopes: [...scopes] });
    const claim = (current: typeof first) =>
      domain.execute(
        "claim_ticket",
        { projectId: project.id, ticketId: current.id, workerId: "w", expectedVersion: 1 },
        worker,
      );
    const [one, two] = [await claim(first), await claim(second)];
    const owned = [
      { ticketId: first.id, expectedVersion: 2, claimId: one.id },
      { ticketId: second.id, expectedVersion: 2, claimId: two.id },
      { ticketId: free.id, expectedVersion: 1 },
    ];
    const bulk = (tickets: typeof owned, actor: Actor) =>
      domain.execute(
        "bulk_update_tickets",
        { projectId: project.id, tickets, changes: { priority: "urgent" } },
        actor,
      );
    const state = async () =>
      Promise.all(
        [first, second, free].map(
          async ({ id }) =>
            (await domain.execute("get_ticket", { projectId: project.id, ticketId: id }, owner))
              .ticket,
        ),
      ).then((rows) => rows.map(({ version, priority }) => [version, priority]));
    const before = await state();
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const [a, b, c] = owned;
    for (const [tickets, actor, code] of [
      [[a!, { ticketId: second.id, expectedVersion: 2 }, c!], worker, "claim_conflict"],
      [[a!, { ...b!, claimId: one.id }, c!], worker, "claim_conflict"],
      [[a!, { ...b!, claimId: crypto.randomUUID() }, c!], worker, "claim_conflict"],
      [owned, other, "claim_conflict"],
      [[a!, { ...b!, expectedVersion: 1 }, c!], worker, "version_conflict"],
      [[a!, b!, { ...c!, claimId: one.id }], worker, "claim_conflict"],
    ] as const)
      await expect(bulk([...tickets], actor)).rejects.toMatchObject({ code });
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
      [two.id],
    );
    await expect(bulk(owned, worker)).rejects.toMatchObject({ code: "claim_conflict" });
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() + interval '1 hour' WHERE id = $1",
      [two.id],
    );
    expect(await state()).toEqual(before);
    expect((await domain.readEvents(owner, cursor, project.id)).items).toEqual([]);
    const rows = await bulk(owned, worker);
    expect(rows.map(({ id, version, priority }) => [id, version, priority])).toEqual([
      [first.id, 3, "urgent"],
      [second.id, 3, "urgent"],
      [free.id, 2, "urgent"],
    ]);
    expect(
      (await domain.readEvents(owner, cursor, project.id)).items.map((event) => event.ticketId),
    ).toEqual([first.id, second.id, free.id]);
    // A person's bulk edit needs no claim, as before.
    const people = await domain.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        tickets: rows.map(({ id, version }) => ({ ticketId: id, expectedVersion: version })),
        changes: { priority: "low" },
      },
      owner,
    );
    expect(people.map(({ priority }) => priority)).toEqual(["low", "low", "low"]);
  });
  it("batches 100-row bulk updates in bounded SQL calls and preserves atomicity, claims, custom fields, and receipts across 201 records", async () => {
    const custom = await domain.execute(
      "create_custom_field",
      {
        projectId: project.id,
        name: "Batch note",
        type: "text",
        required: false,
      },
      owner,
    );
    const extraState = await domain.execute(
      "create_workflow_state",
      { projectId: project.id, name: "Blocked", category: "in_progress", color: "amber" },
      owner,
    );
    // Insert 201 synthetic tickets in one SQL batch so fixture setup stays fast.
    const defaultStates = await domain.execute(
      "list_workflow_states",
      { projectId: project.id },
      owner,
    );
    const todoState = requireRow(defaultStates.find((state) => state.category === "todo"));
    const inProgressState = requireRow(
      defaultStates.find((state) => state.category === "in_progress" && state.id !== extraState.id),
    );
    const created = await fixture.database.db
      .insert(ticketTable)
      .values(
        Array.from({ length: 201 }, (_, index) => ({
          projectId: project.id,
          number: index + 1,
          key: `${project.key}-${index + 1}`,
          title: `Bulk item ${index + 1}`,
          description: "Synthetic ticket for batch validation.",
          acceptanceCriteria: "Updated atomically in batches.",
          status: index === 0 ? "in_progress" : "todo",
          stateId: index === 0 ? extraState.id : todoState.id,
          priority: "medium",
          kind: "feature",
          difficulty: "low",
          automationReady: true,
          position: (index + 1) * 1024,
          customFields: index === 1 ? { [custom.id]: "keep-unless-overwritten" } : {},
          createdBy: owner.id,
        })),
      )
      .returning();
    await fixture.database.pool.query("UPDATE projects SET next_number = 202 WHERE id = $1", [
      project.id,
    ]);
    let statements = 0;
    const counted = createDomain({
      pool: fixture.database.pool,
      db: drizzle(fixture.database.pool, {
        schema: authSchema,
        logger: {
          logQuery() {
            statements++;
          },
        },
      }),
    });
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const batch1Items = created
      .slice(0, 100)
      .map((row) => ({ ticketId: row.id, expectedVersion: row.version }));
    const batch1Request = crypto.randomUUID();
    statements = 0;
    const firstBatch = await counted.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        requestId: batch1Request,
        tickets: batch1Items,
        changes: {
          status: "in_progress",
          priority: "high",
          assigneeId: owner.id,
          labels: ["batched"],
          customFields: { [custom.id]: "batch-1" },
        },
      },
      owner,
    );
    // Batched loading, validation, set-based update, subscriptions, and grouped publication keep SQL count bounded.
    expect(statements).toBeLessThanOrEqual(30);
    expect(firstBatch).toHaveLength(100);
    expect(firstBatch.map((row) => row.id)).toEqual(created.slice(0, 100).map((row) => row.id));
    // Ticket 0 was already in category `in_progress` ("Blocked") so status-only write keeps its state;
    // tickets 1..99 move from `todo` to the category's first state.
    expect(firstBatch[0]!.stateId).toBe(extraState.id);
    expect(firstBatch[1]!.stateId).toBe(inProgressState.id);
    expect(firstBatch[0]!.customFields[custom.id]).toBe("batch-1");
    expect(firstBatch[1]!.customFields[custom.id]).toBe("batch-1");
    const subscribed = await fixture.database.db
      .select({ ticketId: subscriptions.ticketId })
      .from(subscriptions)
      .where(and(eq(subscriptions.projectId, project.id), eq(subscriptions.userId, owner.id)));
    expect(subscribed).toHaveLength(100);
    expect((await domain.readEvents(owner, cursor, project.id)).items).toHaveLength(100);

    // Receipt replay returns the exact 100 rows without writing again or emitting extra events.
    const replayed = await domain.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        requestId: batch1Request,
        tickets: batch1Items,
        changes: {
          status: "in_progress",
          priority: "high",
          assigneeId: owner.id,
          labels: ["batched"],
          customFields: { [custom.id]: "batch-1" },
        },
      },
      owner,
    );
    expect(replayed.map((row) => [row.id, row.version])).toEqual(
      firstBatch.map((row) => [row.id, row.version]),
    );
    expect((await domain.readEvents(owner, cursor, project.id)).items).toHaveLength(100);

    // Duplicate resolved ticket (UUID + key) fails cleanly without changing anything.
    await expect(
      domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          tickets: [
            { ticketId: created[100]!.id, expectedVersion: 1 },
            { ticketId: created[100]!.key, expectedVersion: 1 },
          ],
          changes: { priority: "urgent" },
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "validation_error" });

    // Batch 2 (100..199): stale version on one item and mixed claims roll back the entire batch.
    const worker = await domain.actor(owner.id, {
      ownerId: "batch-worker",
      scopes: ["read", "write", "claim"],
    });
    const claimedTicket = created[105]!;
    const claim = await domain.execute(
      "claim_ticket",
      {
        projectId: project.id,
        ticketId: claimedTicket.id,
        workerId: "w-batch",
        expectedVersion: 1,
      },
      worker,
    );
    const staleTicket = created[150]!;
    const bumped = await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: staleTicket.id,
        expectedVersion: 1,
        changes: { title: "Bumped before batch 2" },
      },
      owner,
    );
    const cursorBeforeBatch2 = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const batch2Request = crypto.randomUUID();
    const staleBatch2 = created.slice(100, 200).map((row) => ({
      ticketId: row.id,
      expectedVersion: row.id === claimedTicket.id ? claim.ticket.version : row.version,
      ...(row.id === claimedTicket.id ? { claimId: claim.id } : {}),
    }));
    // Stale version rolls back all 100 items and emits 0 events.
    await expect(
      domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          requestId: batch2Request,
          tickets: staleBatch2,
          changes: { priority: "high" },
        },
        worker,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    // Missing claim on a claimed ticket in a mixed batch rolls back all 100 items.
    const reconciledMissingClaim = staleBatch2.map((item) =>
      item.ticketId === staleTicket.id
        ? { ...item, expectedVersion: bumped.version }
        : item.ticketId === claimedTicket.id
          ? { ticketId: item.ticketId, expectedVersion: item.expectedVersion }
          : item,
    );
    await expect(
      domain.execute(
        "bulk_update_tickets",
        {
          projectId: project.id,
          tickets: reconciledMissingClaim,
          changes: { priority: "high" },
        },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    expect((await domain.readEvents(owner, cursorBeforeBatch2, project.id)).items).toHaveLength(0);

    // Reconciled batch 2 with the active claim succeeds in bounded SQL calls.
    const reconciledBatch2 = staleBatch2.map((item) =>
      item.ticketId === staleTicket.id ? { ...item, expectedVersion: bumped.version } : item,
    );
    statements = 0;
    const secondBatch = await counted.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        requestId: batch2Request,
        tickets: reconciledBatch2,
        changes: { priority: "high" },
      },
      worker,
    );
    expect(statements).toBeLessThanOrEqual(30);
    expect(secondBatch).toHaveLength(100);
    // Batch 3 (item 201) completes the 201-ticket edit.
    const thirdBatch = await domain.execute(
      "bulk_update_tickets",
      {
        projectId: project.id,
        requestId: crypto.randomUUID(),
        tickets: [{ ticketId: created[200]!.key, expectedVersion: 1 }],
        changes: { priority: "high" },
      },
      worker,
    );
    expect(thirdBatch).toHaveLength(1);
    expect(thirdBatch[0]!.id).toBe(created[200]!.id);
    // Exact event count since batch 2 started: 100 (batch 2) + 1 (batch 3) = 101.
    expect((await domain.readEvents(owner, cursorBeforeBatch2, project.id)).items).toHaveLength(
      101,
    );
  });
  it("deletes a selection atomically after validating every ticket", async () => {
    const parent = await ticket("Parent"),
      stays = await ticket("Child that stays"),
      leaves = await ticket("Child that leaves"),
      claimed = await ticket("Claimed");
    for (const child of [stays, leaves])
      await domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: child.id,
          expectedVersion: child.version,
          changes: { parentId: parent.id },
        },
        owner,
      );
    const worker = await domain.actor(owner.id, { ownerId: "worker", scopes: ["read", "claim"] });
    await domain.execute(
      "claim_ticket",
      { projectId: project.id, ticketId: claimed.id, workerId: "w1", expectedVersion: 1 },
      worker,
    );
    const remaining = async () =>
      (await domain.execute("list_tickets", { projectId: project.id }, owner)).total;
    const selection = [
      { ticketId: parent.id, expectedVersion: 1 },
      { ticketId: leaves.key, expectedVersion: 2 },
    ];
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    for (const [tickets, actor, code] of [
      [[...selection, { ticketId: claimed.id, expectedVersion: 2 }], owner, "claim_conflict"],
      [[...selection, { ticketId: stays.id, expectedVersion: 1 }], owner, "version_conflict"],
      [[...selection, { ticketId: crypto.randomUUID(), expectedVersion: 1 }], owner, "not_found"],
      [
        [...selection, { ticketId: parent.key.toLowerCase(), expectedVersion: 1 }],
        owner,
        "validation_error",
      ],
      [selection, writer, "forbidden"],
    ] as const)
      await expect(
        domain.execute("bulk_delete_tickets", { projectId: project.id, tickets }, actor),
      ).rejects.toMatchObject({ code });
    expect(await remaining()).toBe(4);
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const input = { projectId: project.id, tickets: selection, requestId: crypto.randomUUID() };
    expect(await domain.execute("bulk_delete_tickets", input, owner)).toEqual({ ok: true });
    expect(await domain.execute("bulk_delete_tickets", input, owner)).toEqual({ ok: true });
    expect(await remaining()).toBe(2);
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: stays.id }, owner))
        .ticket,
    ).toMatchObject({ parentId: null, version: 3 });
    const events = (await domain.readEvents(owner, cursor, project.id)).items;
    expect(events.map((event) => [event.type, event.ticketId, event.data.key])).toEqual([
      ["ticket.updated", stays.id, stays.key],
      ["ticket.deleted", parent.id, parent.key],
      ["ticket.deleted", leaves.id, leaves.key],
    ]);
  });
  it("lists only tickets that contain the query text, by relevance unless sorted", async () => {
    const projectId = project.id;
    const create = (title: string, priority: "low" | "urgent", description = "") =>
      domain.execute(
        "create_ticket",
        { projectId, title, priority, description, assigneeId: owner.id },
        owner,
      );
    const titled = await create("Configure oxlint rules", "low");
    const described = await create("Tidy the CI config", "urgent", "Run oxlint before the tests.");
    const near = await create("Fix lint warnings", "urgent");
    // An external index with fuzzy terms also returns `lint` for `oxlint`, ranked below exact hits.
    const ranked = [titled.id, described.id, near.id];
    const fuzzy = createDomain(fixture.database, {
      search: {
        where: async () => ({
          where: inArray(ticketTable.id, ranked),
          rank: sql<number>`array_position(${`{${ranked.join(",")}}`}::uuid[], ${ticketTable.id})`,
          engine: "index",
          indexing: false,
        }),
      },
    });
    for (const engine of [fuzzy, domain]) {
      const list = (input: { sort?: "priority" } = {}) =>
        engine.execute("list_tickets", { projectId, q: "oxlint", ...input }, owner);
      const relevant = await list();
      expect(relevant.items.map((row) => row.id)).toEqual([titled.id, described.id]);
      expect(relevant.total).toBe(2);
      expect((await list({ sort: "priority" })).items.map((row) => row.id)).toEqual([
        described.id,
        titled.id,
      ]);
      const work = await engine.execute("list_my_work", { q: "oxlint" }, owner);
      expect(work.items.map((row) => row.id)).toEqual([titled.id, described.id]);
      expect(work.total).toBe(2);
    }
    const input = { projectId, q: "oxlint", limit: 1 };
    const first = await fuzzy.execute("list_tickets", { ...input, continuation: "start" }, owner);
    ranked.push(requireRow(ranked.shift()));
    await expect(
      fuzzy.execute(
        "list_tickets",
        { ...input, offset: 1, continuation: first.continuations?.[0] },
        owner,
      ),
    ).rejects.toMatchObject({ code: "stale_continuation" });
  });
  it("searches tickets by key or text across accessible projects", async () => {
    const other = await domain.execute(
      "create_project",
      { key: `S${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Second project" },
      owner,
    );
    const here = await ticket("Rotate the signing key");
    const there = await domain.execute(
      "create_ticket",
      { projectId: other.id, title: "Signing key rotation runbook" },
      owner,
    );
    const found = await domain.execute("search_tickets", { q: "signing key" }, owner);
    expect(found.items.map((item) => item.ticket.id).toSorted()).toEqual(
      [here.id, there.id].toSorted(),
    );
    expect(found.items.find((item) => item.ticket.id === there.id)?.project).toMatchObject({
      id: other.id,
      key: other.key,
      name: "Second project",
    });
    const byKey = await domain.execute("search_tickets", { q: there.key.toLowerCase() }, owner);
    expect(byKey.items[0]?.ticket.id).toBe(there.id);
    // A workspace filter narrows the listing; it is not a membership requirement.
    const bound = await domain.actor(owner.id, {
      ownerId: "credential",
      scopes: ["read"],
      projectIds: [project.id],
    });
    expect(
      (
        await domain.execute(
          "search_tickets",
          { q: "signing key", workspaceId: project.workspaceId },
          bound,
        )
      ).items.map((item) => item.ticket.id),
    ).toEqual([here.id]);
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: here.id,
        expectedVersion: here.version,
        changes: { archived: true },
      },
      owner,
    );
    expect((await domain.execute("search_tickets", { q: "signing key" }, bound)).items).toEqual([]);
    expect((await domain.execute("search_tickets", { q: "signing key" }, outsider)).items).toEqual(
      [],
    );
  });
  it("ranks title matches above newer text-only matches on PostgreSQL", async () => {
    const token = `rank${crypto.randomUUID().slice(0, 8)}`;
    const create = (title: string, description = "") =>
      domain.execute("create_ticket", { projectId: project.id, title, description }, owner);
    const titled = await create(`Rotate ${token} credentials`);
    const described = await create("Unrelated title", `Mentions ${token} only in the body.`);
    const order = [titled.id, described.id];
    expect(
      (await domain.execute("search_tickets", { q: token }, owner)).items.map(
        (item) => item.ticket.id,
      ),
    ).toEqual(order);
    expect(
      (await domain.execute("search_workspace", { q: token, type: "ticket" }, owner)).items.map(
        (item) => item.ticket?.id,
      ),
    ).toEqual(order);
  });
  it("matches double-quoted segments as exact phrases alongside the other terms", async () => {
    const create = (title: string, description = "") =>
      domain.execute("create_ticket", { projectId: project.id, title, description }, owner);
    const live = await create("Mark sessions done", "Leave the live activity after acknowledge.");
    const titled = await create("End the live activity on completion");
    const native = await create("Refine native activity screens");
    const like = await create("Feels like activity tracking");
    const mine = new Set([live.id, titled.id, native.id, like.id]);
    const found = async (q: string) =>
      (await domain.execute("search_tickets", { q, limit: 50 }, owner)).items
        .map((item) => item.ticket.id)
        .filter((id) => mine.has(id))
        .toSorted();
    expect(await found('"live activity"')).toEqual([live.id, titled.id].toSorted());
    expect(await found('"live activity" acknowledge')).toEqual([live.id]);
    expect(await found('live "activity')).toEqual([]);
    // Repeated phrases count once, and only the first 8 distinct phrases count.
    expect(await found('"live activity" '.repeat(12).trim())).toEqual(
      [live.id, titled.id].toSorted(),
    );
    expect(parseQuery('"a" "A" "b" "c" "d" "e" "f" "g" "h" "i" "j" rest')).toEqual({
      phrases: ["a", "b", "c", "d", "e", "f", "g", "h"],
      terms: "rest",
    });
    const listed = await domain.execute(
      "list_tickets",
      { projectId: project.id, q: '"live activity"' },
      owner,
    );
    expect(listed.items.map((row) => row.id).toSorted()).toEqual([live.id, titled.id].toSorted());
  });
  it("matches quoted segments on word boundaries and unquoted text anywhere", async () => {
    const create = (title: string, description = "") =>
      domain.execute("create_ticket", { projectId: project.id, title, description }, owner);
    const ime = await create("IME Enter handling", `${"sometime ".repeat(60)}IME composition`);
    const time = await create(
      "wall-clock time sweep",
      "Keep exp-v0.52.61 and exp-v0x52x6 on the --source toolbox.",
    );
    const flag = await create("Pass --source tool to the exp-v0.52.6 build");
    const cafe = await create("Order café au lait");
    const described = await create("Commit text", "Only the description\nnames the ime.");
    const mine = new Set([ime.id, time.id, flag.id, cafe.id, described.id]);
    const listed = async (q: string) =>
      (await domain.execute("list_tickets", { projectId: project.id, q, limit: 100 }, owner)).items
        .map((row) => row.id)
        .filter((id) => mine.has(id));
    const searched = async (q: string) =>
      (await domain.execute("search_tickets", { q, limit: 50 }, owner)).items
        .map((item) => item.ticket.id)
        .filter((id) => mine.has(id));
    const cases: [string, { id: string }[]][] = [
      ['"IME"', [ime, described]],
      ['"ime"', [ime, described]],
      ["IME", [ime, time, described]],
      ['"enter handling"', [ime]],
      ['"handling enter"', []],
      ['"enter handl"', []],
      ['"IME" "enter"', [ime]],
      ['"IME" "sweep"', []],
      ['"description names"', [described]],
      ['"--source tool"', [flag]],
      ['"exp-v0.52.6"', [flag]],
      ['"caf"', []],
      ['"(*[{\\+?^$|ime"', []],
      [`"${ime.key}"`, [ime]],
    ];
    for (const [q, expected] of cases) {
      const ids = expected.map((row) => row.id).toSorted();
      expect((await listed(q)).toSorted(), `list_tickets ${q}`).toEqual(ids);
      expect((await searched(q)).toSorted(), `search_tickets ${q}`).toEqual(ids);
    }
    // A title match still ranks above a more recent match elsewhere.
    expect(await listed('"IME"')).toEqual([ime.id, described.id]);
    expect(await searched('"IME"')).toEqual([ime.id, described.id]);
    // The snippet shows the term itself, not the first word containing it.
    const { items } = await domain.execute(
      "search_tickets",
      { q: '"IME"', limit: 50, view: "summary" },
      owner,
    );
    expect(items.find((item) => item.ticket.id === ime.id)?.snippet).toContain("IME composition");
  });
  it("summarizes eligible ticket rows by default without losing readiness reasons", async () => {
    const input = { projectId: project.id };
    const blocker = await ticket();
    const dependent = await domain.execute(
      "create_ticket",
      {
        ...input,
        title: "Blocked work",
        description: "Requires the prerequisite.",
        acceptanceCriteria: "Verify the dependency.",
        blockedBy: [blocker.id],
      },
      owner,
    );
    const page = await domain.execute("list_eligible_tickets", input, owner);
    const summaries = await domain.execute(
      "list_tickets",
      { ...input, view: "summary", sort: "number", order: "asc" },
      owner,
    );
    expect(page.items.map((row) => row.ticket)).toEqual(summaries.items);
    expect(page.items[1]?.readiness).toMatchObject({
      ready: false,
      reasons: [
        { code: "not_enabled" },
        { code: "missing_difficulty" },
        { code: "dependency", ticketId: blocker.id },
      ],
    });
    const full = await domain.execute("list_eligible_tickets", { ...input, view: "full" }, owner);
    expect(full.items.map((row) => row.ticket)).toEqual([blocker, dependent]);
    expect(full.items.map((row) => row.readiness)).toEqual(page.items.map((row) => row.readiness));
  });
  it("returns compact summary rows with a snippet of the matching text", async () => {
    const token = `sum${crypto.randomUUID().slice(0, 8)}`;
    const body = "x".repeat(5000);
    const created: { id: string }[] = [];
    for (let index = 0; index < 50; index++)
      created.push(
        await domain.execute(
          "create_ticket",
          {
            projectId: project.id,
            title: index === 0 ? `Title match ${token}` : `Ticket ${index}`,
            description: index === 0 ? body : `${body} the ${token} detail ${body}`,
            acceptanceCriteria: "Covered by tests.",
            labels: ["search"],
          },
          owner,
        ),
      );
    const summary = await domain.execute(
      "search_tickets",
      { q: token, view: "summary", limit: 50 },
      owner,
    );
    expect(summary.items).toHaveLength(50);
    expect(JSON.stringify(summary).length).toBeLessThan(40_000);
    const fields = [
      "archived",
      "automationReady",
      "difficulty",
      "epicId",
      "epicIds",
      "id",
      "key",
      "kind",
      "labels",
      "number",
      "priority",
      "projectId",
      "scopes",
      "stateId",
      "status",
      "title",
      "updatedAt",
      "version",
    ];
    for (const item of summary.items) expect(Object.keys(item.ticket).toSorted()).toEqual(fields);
    const snippets = new Map(summary.items.map((item) => [item.ticket.id, item.snippet]));
    expect(snippets.get(created[0]!.id)).toBe("");
    const snippet = snippets.get(created[1]!.id) ?? "";
    expect(snippet).toContain(`the ${token} detail`);
    expect(snippet.length).toBeLessThanOrEqual(240);
    // Omitting `view` keeps whole tickets without snippets.
    const full = await domain.execute("search_tickets", { q: token, limit: 50 }, owner);
    expect(full.items[0]?.ticket.description).toBeDefined();
    expect(full.items[0]).not.toHaveProperty("snippet");
    const page = await domain.execute(
      "list_tickets",
      { projectId: project.id, q: token, view: "summary", limit: 50 },
      owner,
    );
    expect(page.total).toBe(50);
    for (const row of page.items) expect(Object.keys(row).toSorted()).toEqual(fields);
    const list = await domain.execute(
      "list_tickets",
      { projectId: project.id, q: token, view: "list", limit: 50 },
      owner,
    );
    expect(list.items.map((item) => item.id)).toEqual(page.items.map((item) => item.id));
    expect(list.total).toBe(50);
    const reference = await domain.execute(
      "list_tickets",
      { projectId: project.id, ticketId: created[1]!.id, view: "list", archived: "include" },
      owner,
    );
    expect(reference.total).toBe(1);
    expect(reference.items).toEqual(list.items.filter((row) => row.id === created[1]!.id));
    for (const item of list.items) {
      expect(item).toHaveProperty("assigneeId", null);
      expect(item).not.toHaveProperty("description");
      expect(item).not.toHaveProperty("acceptanceCriteria");
    }
    const results = await domain.execute(
      "search_workspace",
      { q: token, type: "ticket", view: "summary", limit: 50 },
      owner,
    );
    expect(results.items).toHaveLength(50);
    for (const item of results.items)
      expect(Object.keys(item.ticket ?? {}).toSorted()).toEqual(fields);
    expect(results.items.find((item) => item.id === created[1]!.id)?.snippet).toContain(
      `the ${token} detail`,
    );
    const plain = await domain.execute("search_workspace", { q: token, type: "ticket" }, owner);
    expect(Object.keys(plain.items[0]?.ticket ?? {}).toSorted()).toEqual([
      "id",
      "key",
      "status",
      "title",
    ]);
    expect(plain.items[0]).not.toHaveProperty("snippet");
  });
  it("filters tickets by any-of and none-of values through one predicate catalog", async () => {
    const create = (title: string, fields: Record<string, unknown>) =>
      domain.execute("create_ticket", { projectId: project.id, title, ...fields }, owner);
    const alpha = await create("Alpha", {
        status: "todo",
        priority: "high",
        labels: ["x"],
        difficulty: "med",
        assigneeId: owner.id,
      }),
      beta = await create("Beta", {
        status: "in_progress",
        priority: "low",
        labels: ["y"],
        automationReady: true,
      }),
      gamma = await create("Gamma", {
        status: "done",
        labels: ["x", "y, z"],
        difficulty: "high",
        automationReady: true,
        holdReason: "Waiting on a person",
      });
    const ids = async (filter: Record<string, unknown>) =>
      (await domain.execute("list_tickets", { projectId: project.id, ...filter }, owner)).items
        .map((row) => row.id)
        .toSorted();
    expect(await ids({ status: ["todo", "in_progress"] })).toEqual(sorted(alpha, beta));
    expect(await ids({ status: "todo" })).toEqual(sorted(alpha));
    expect(await ids({ statusNot: ["done"] })).toEqual(sorted(alpha, beta));
    expect(await ids({ label: ["x", "y, z"] })).toEqual(sorted(alpha, gamma));
    expect(await ids({ labelNot: ["x"] })).toEqual(sorted(beta));
    expect(await ids({ assigneeId: ["none"] })).toEqual(sorted(beta, gamma));
    expect(await ids({ assigneeIdNot: ["none"] })).toEqual(sorted(alpha));
    expect(await ids({ assigneeId: [owner.id, "none"] })).toEqual(sorted(alpha, beta, gamma));
    // Excluding a value keeps tickets where the field is unset.
    expect(await ids({ difficultyNot: ["med"] })).toEqual(sorted(beta, gamma));
    expect(await ids({ priority: ["high", "low"], labelNot: ["y"] })).toEqual(sorted(alpha));
    // Not ready and held both need a person.
    expect(await ids({ automation: "manual" })).toEqual(sorted(alpha, gamma));
    expect(await ids({ automation: "ready" })).toEqual(sorted(beta));
    expect(await ids({ automationNot: "manual" })).toEqual(sorted(beta));
    expect(await ids({ automationNot: "ready" })).toEqual(sorted(alpha, gamma));
    expect(await ids({ automation: ["ready", "manual"] })).toEqual(sorted(alpha, beta, gamma));
    await domain.execute(
      "save_view",
      { projectId: project.id, name: "Needs a person", filters: { automation: "manual" } },
      owner,
    );
    const manualView = (await domain.execute("list_views", { projectId: project.id }, owner)).find(
      (view) => view.name === "Needs a person",
    );
    expect(manualView?.filters.automation).toBe("manual");
    expect(await ids({ ...manualView?.filters })).toEqual(sorted(alpha, gamma));
    await expect(
      domain.execute(
        "list_tickets",
        { projectId: project.id, status: ["todo"], statusNot: ["todo"] },
        owner,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    await expect(
      domain.execute(
        "list_tickets",
        { projectId: project.id, label: Array.from({ length: 26 }, (_, index) => `l${index}`) },
        owner,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    await expect(
      domain.execute(
        "save_view",
        { projectId: project.id, name: "Conflict", filters: { label: "x", labelNot: "x" } },
        owner,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
  });
  it("filters by authoritative eligibility, attaches row readiness, and redacts restricted blockers", async () => {
    let now = new Date("2026-12-15T12:00:00.000Z");
    const timed = createDomain(fixture.database, { now: () => now });
    const create = (title: string, fields: Record<string, unknown> = {}) =>
      timed.execute(
        "create_ticket",
        {
          projectId: project.id,
          title,
          description: "Complete specification.",
          acceptanceCriteria: "Verified by tests.",
          difficulty: "med",
          automationReady: true,
          ...fields,
        },
        owner,
      );
    const ready = await create("Ready to claim");
    const manualTicket = await create("Manual only", { automationReady: false });
    const backlogReadyFields = await create("Backlog non-todo", { status: "backlog" });
    const inProgressUnclaimed = await create("In progress unclaimed", { status: "in_progress" });
    const missingDescWhitespace = await create("Whitespace description", {
      description: " \n\t ",
    });
    const missingCriteriaWhitespace = await create("Whitespace criteria", {
      acceptanceCriteria: "\t  ",
    });
    const missingDifficulty = await create("Missing difficulty", { difficulty: null });
    const held = await create("Held ticket", { holdReason: "Waiting on design" });
    const blockerSame = await create("Same-project blocker", { automationReady: false });
    const blockedBySame = await create("Blocked by same-project", {
      blockedBy: [blockerSame.id],
    });
    const parentWithChild = await create("Parent waiting on child");
    const unfinishedChild = await create("Unfinished child", {
      parentId: parentWithChild.id,
      automationReady: false,
    });
    const duplicateTicket = await create("Duplicate ticket");
    await timed.execute(
      "add_relation",
      {
        projectId: project.id,
        ticketId: duplicateTicket.id,
        targetId: ready.id,
        type: "duplicate",
      },
      owner,
    );
    const multiReason = await create("Held blocked missing backlog", {
      status: "backlog",
      difficulty: null,
      holdReason: "Waiting on review",
      blockedBy: [blockerSame.id],
    });
    const claimedTicket = await create("Will be claimed");
    const claim = await timed.execute(
      "claim_ticket",
      {
        projectId: project.id,
        ticketId: claimedTicket.id,
        workerId: "worker-alpha",
        leaseSeconds: 60,
      },
      owner,
    );
    const restrictedProject = await timed.execute(
      "create_project",
      { key: `R${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Restricted project" },
      owner,
    );
    const secretBlocker = await timed.execute(
      "create_ticket",
      { projectId: restrictedProject.id, title: "Secret prerequisite" },
      owner,
    );
    const blockedByRestricted = await create("Blocked by restricted", {
      blockedBy: [secretBlocker.id],
    });
    await timed.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );

    // Helper: compare list_tickets(eligibility) against authoritative list_eligible_tickets (KAN-108)
    // and get_ticket across every open ticket, plus verify view:"list" row readiness parity.
    const verifyParity = async (actor: Actor) => {
      const compact = await timed.execute(
        "list_eligible_tickets",
        { projectId: project.id, limit: 100 },
        actor,
      );
      const listAll = await timed.execute(
        "list_tickets",
        {
          projectId: project.id,
          view: "list" as const,
          statusNot: ["done", "cancelled"],
          sort: "number",
          order: "asc",
          limit: 100,
        },
        actor,
      );
      expect(listAll.total).toBe(compact.total);
      const compactById = new Map(compact.items.map((item) => [item.ticket.id, item.readiness]));
      for (const row of listAll.items) {
        expect(row.readiness).toEqual(compactById.get(row.id));
      }
      for (const bucket of eligibilityFilters) {
        const expected = compact.items
          .filter((item) => eligibilityCategories(item.readiness).includes(bucket))
          .map((item) => item.ticket.id)
          .toSorted();
        const filtered = await timed.execute(
          "list_tickets",
          {
            projectId: project.id,
            view: "list",
            statusNot: ["done", "cancelled"],
            eligibility: bucket,
            limit: 100,
          },
          actor,
        );
        expect(filtered.total, bucket).toBe(expected.length);
        expect(filtered.items.map((row) => row.id).toSorted(), bucket).toEqual(expected);
        const excluded = await timed.execute(
          "list_tickets",
          {
            projectId: project.id,
            view: "list",
            statusNot: ["done", "cancelled"],
            eligibilityNot: bucket,
            limit: 100,
          },
          actor,
        );
        expect(excluded.total, `not:${bucket}`).toBe(compact.total - expected.length);
        expect(
          excluded.items.every((row) => !expected.includes(row.id)),
          `not:${bucket}`,
        ).toBe(true);
      }
    };

    // Before expiry: claimedTicket is actively claimed, nothing is expired.
    await verifyParity(owner);
    await verifyParity(writer);

    // Verify independent automation vs eligibility combinations and exact memberships.
    const ids = async (filter: Record<string, unknown>, actor: Actor = owner) =>
      (
        await timed.execute("list_tickets", { projectId: project.id, limit: 100, ...filter }, actor)
      ).items
        .map((row) => row.id)
        .toSorted();
    expect(await ids({ eligibility: "ready" })).toEqual(sorted(ready));
    expect(await ids({ eligibility: "blocked" })).toEqual(
      sorted(blockedBySame, parentWithChild, multiReason, blockedByRestricted),
    );
    expect(await ids({ eligibility: "missing_requirements" })).toEqual(
      sorted(missingDescWhitespace, missingCriteriaWhitespace, missingDifficulty, multiReason),
    );
    expect(await ids({ eligibility: "held" })).toEqual(sorted(held, multiReason));
    expect(await ids({ eligibility: "claimed" })).toEqual(sorted(claimedTicket));
    expect(await ids({ eligibility: "expired_claim" })).toEqual([]);
    // Non-To-do and duplicate tickets stay out of ready even though automation=ready includes them.
    expect(await ids({ automation: "ready", eligibility: "ready" })).toEqual(sorted(ready));
    expect(await ids({ automation: "ready", eligibilityNot: "ready" })).toContain(
      backlogReadyFields.id,
    );
    expect(await ids({ automation: "ready", eligibilityNot: "ready" })).toContain(
      inProgressUnclaimed.id,
    );
    expect(await ids({ automation: "ready", eligibilityNot: "ready" })).toContain(
      duplicateTicket.id,
    );
    expect(await ids({ automation: "manual", eligibility: "blocked" })).toEqual(
      sorted(multiReason),
    );
    expect(await ids({ automation: "manual", eligibilityNot: ["held", "blocked"] })).toEqual(
      sorted(manualTicket, blockerSame, unfinishedChild),
    );

    // Filtering happens before paging and continuation boundaries carry exact filtered totals.
    const paged = await timed.execute(
      "list_tickets",
      {
        projectId: project.id,
        view: "list",
        eligibility: ["blocked", "held"],
        sort: "number",
        limit: 2,
        continuation: "start",
      },
      owner,
    );
    expect(paged.total).toBe(5);
    expect(paged.items).toHaveLength(2);
    expect(paged.continuations).toHaveLength(2);
    const page2 = await timed.execute(
      "list_tickets",
      {
        projectId: project.id,
        view: "list",
        eligibility: ["blocked", "held"],
        sort: "number",
        limit: 2,
        offset: 2,
        continuation: requireRow(paged.continuations?.[0]),
      },
      owner,
    );
    expect(page2.total).toBe(5);
    expect(page2.items).toHaveLength(2);

    // Saved views round-trip every eligibility bucket and independent automation combination.
    for (const [name, filters] of [
      ["Ready queue", { eligibility: "ready" as EligibilityFilter }],
      ["Blocked or held", { eligibility: ["blocked", "held"] as EligibilityFilter[] }],
      ["Manual blocked", { automation: "manual" as const, eligibility: "blocked" as const }],
    ] as const) {
      await timed.execute("save_view", { projectId: project.id, name, filters }, owner);
    }
    const savedViews = await timed.execute("list_views", { projectId: project.id }, owner);
    for (const [name, expected] of [
      ["Ready queue", sorted(ready)],
      [
        "Blocked or held",
        sorted(held, blockedBySame, parentWithChild, multiReason, blockedByRestricted),
      ],
      ["Manual blocked", sorted(multiReason)],
    ] as const) {
      const view = requireRow(savedViews.find((item) => item.name === name));
      expect(await ids({ ...view.filters })).toEqual(expected);
    }

    // Restricted cross-project blocker: reader (without access to restrictedProject) sees no leaked
    // key, ID, or project ID in get_ticket, list_eligible_tickets, or list_tickets(view:"list"),
    // while owner sees the readable dependency link metadata.
    const readerDetail = await timed.execute(
      "get_ticket",
      { projectId: project.id, ticketId: blockedByRestricted.id },
      writer,
    );
    expect(readerDetail.readiness.ready).toBe(false);
    expect(readerDetail.readiness.reasons).toEqual([
      {
        code: "dependency",
        message: "A restricted dependency is unfinished",
        restricted: true,
      },
    ]);
    const readerBlocked = await timed.execute(
      "list_tickets",
      { projectId: project.id, view: "list" as const, eligibility: "blocked", limit: 100 },
      writer,
    );
    const readerRestrictedRow = requireRow(
      readerBlocked.items.find((row) => row.id === blockedByRestricted.id),
    );
    expect(readerRestrictedRow.readiness).toEqual(readerDetail.readiness);
    expect(JSON.stringify(readerRestrictedRow)).not.toContain(secretBlocker.key);
    expect(JSON.stringify(readerRestrictedRow)).not.toContain(secretBlocker.id);
    expect(JSON.stringify(readerRestrictedRow)).not.toContain(restrictedProject.id);
    const ownerRestrictedRow = requireRow(
      (
        await timed.execute(
          "list_tickets",
          { projectId: project.id, view: "list" as const, ticketId: blockedByRestricted.id },
          owner,
        )
      ).items[0],
    );
    expect(ownerRestrictedRow.readiness?.reasons).toEqual([
      {
        code: "dependency",
        message: `${secretBlocker.key} is unfinished`,
        ticketId: secretBlocker.id,
        ticketKey: secretBlocker.key,
        ticketProjectId: restrictedProject.id,
      },
    ]);

    // Completing the child unblocks the parent immediately.
    await timed.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: unfinishedChild.id,
        expectedVersion: unfinishedChild.version,
        changes: { status: "done" },
      },
      owner,
    );
    expect(await ids({ eligibility: "ready" })).toEqual(sorted(ready, parentWithChild));

    // Advance injected clock to exact expiry boundary (expiresAt <= now): flips from claimed to
    // expired_claim with full parity across SQL filter, list_tickets, list_eligible_tickets, and get_ticket.
    now = new Date(claim.expiresAt);
    await verifyParity(owner);
    expect(await ids({ eligibility: "claimed" })).toEqual([]);
    expect(await ids({ eligibility: "expired_claim" })).toEqual(sorted(claimedTicket));
    await timed.execute(
      "recover_claim",
      {
        projectId: project.id,
        ticketId: claimedTicket.id,
        claimId: claim.id,
        expectedVersion: claim.ticket.version,
        reason: "Confirmed worker stopped",
        confirmedStopped: true,
        reschedule: true,
      },
      owner,
    );
    expect(await ids({ eligibility: "expired_claim" })).toEqual([]);
    expect(await ids({ eligibility: "ready" })).toEqual(
      sorted(ready, parentWithChild, claimedTicket),
    );
  });
  it("searches tickets, projects, comments, and activity within access", async () => {
    const token = `q${crypto.randomUUID().slice(0, 8)}`;
    const board = await domain.execute(
      "create_project",
      {
        key: `B${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        name: `${token} board`,
        description: "Planning board",
      },
      owner,
    );
    const hidden = await domain.execute(
      "create_project",
      { key: `H${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Hidden project" },
      owner,
    );
    const open = await domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title: `Rotate ${token} keys`,
        description: `Before rotation, read the ${token} runbook carefully.`,
      },
      owner,
    );
    const done = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Closed work", status: "done" },
      owner,
    );
    const comment = await domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: done.id, body: `The ${token} fix shipped.` },
      owner,
    );
    const secret = await domain.execute(
      "create_ticket",
      { projectId: hidden.id, title: `Secret ${token} payroll` },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    const search = (actor: Actor, input: Record<string, unknown> = {}) =>
      domain.execute("search_workspace", { q: token, ...input }, actor);
    const all = await search(owner);
    expect(all.counts).toEqual({ project: 1, ticket: 2, comment: 1, activity: 0 });
    expect(all.items.map((item) => [item.type, item.id])).toEqual([
      ["project", board.id],
      ["ticket", secret.id],
      ["ticket", open.id],
      ["comment", comment.id],
    ]);
    expect(all).toMatchObject({ total: 4, engine: "postgres", indexing: false });
    const ticketHit = all.items.find((item) => item.id === open.id);
    expect(ticketHit).toMatchObject({
      title: `Rotate ${token} keys`,
      ticket: { id: open.id, key: open.key, status: open.status },
      project: { id: project.id, key: project.key },
    });
    expect(ticketHit?.excerpt).toContain(`read the ${token} runbook`);
    expect(all.items.find((item) => item.type === "comment")).toMatchObject({
      ticket: { id: done.id, key: done.key },
      excerpt: `The ${token} fix shipped.`,
      actorId: owner.id,
    });
    // A reader sees only accessible projects; counts exclude what they cannot open.
    const reader = await search(writer);
    expect(reader.counts).toEqual({ project: 0, ticket: 1, comment: 1, activity: 0 });
    expect(reader.items.map((item) => item.id)).toEqual([open.id, comment.id]);
    const suggest = (q: string) =>
      domain.execute("suggest_workspace", { q, workspaceId: project.workspaceId }, writer);
    expect(await suggest(token)).toEqual({
      items: reader.items,
      hasMore: false,
      engine: "postgres",
      indexing: false,
    });
    expect((await suggest(secret.key)).items).toEqual([]);
    expect((await suggest(`"Rotate ${token}"`)).items.map((item) => item.id)).toEqual([open.id]);
    expect((await suggest(`"otate ${token}"`)).items).toEqual([]);
    expect((await search(outsider)).total).toBe(0);
    // Pages walk one stable order, and a type narrows the page without changing counts.
    const first = await search(owner, { limit: 2 }),
      second = await search(owner, { limit: 2, offset: 2 });
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(
      all.items.map((item) => item.id),
    );
    const comments = await search(owner, { type: "comment" });
    expect(comments).toMatchObject({ total: 1, counts: all.counts });
    expect(comments.items.map((item) => item.id)).toEqual([comment.id]);
    // Property filters restrict results to matching tickets and their comments.
    const closed = await search(owner, { status: ["done"] });
    expect(closed.counts).toEqual({ project: 0, ticket: 0, comment: 1, activity: 0 });
    // A ticket key ranks its ticket first, then its activity follows the other results.
    const byKey = await search(owner, { q: done.key.toLowerCase() });
    expect(byKey.items[0]).toMatchObject({ type: "ticket", id: done.id });
    expect(
      byKey.items.filter((item) => item.type === "activity").map((item) => item.title),
    ).toEqual([
      `Comment added · ${done.key} · Closed work`,
      `Ticket created · ${done.key} · Closed work`,
    ]);
    // Activity matches an active actor's name; disabled identities are not matched.
    const editor = await fixture.auth.api.createUser({
      body: {
        name: `Editor ${token}`,
        email: `${token}@example.test`,
        password: "Isolated fixture password 42!",
        role: "user",
      },
    });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: `${token}@example.test`, role: "writer" },
      owner,
    );
    const editorActor = await domain.actor(editor.user.id);
    await domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: open.id, body: "Reviewed." },
      editorActor,
    );
    expect((await search(owner, { type: "activity" })).items.map((item) => item.actorId)).toEqual([
      editor.user.id,
    ]);
    await fixture.database.pool.query(`UPDATE "user" SET banned = true WHERE id = $1`, [
      editor.user.id,
    ]);
    expect((await search(owner)).counts.activity).toBe(0);
    // More hits than fit in the palette, including the exact ticket and its activity.
    for (let i = 0; i < 7; i++)
      await domain.execute(
        "add_comment",
        { projectId: project.id, ticketId: open.id, body: `Follow up on ${done.key} #${i}` },
        owner,
      );
    const suggestions = await suggest(done.key.toLowerCase());
    expect(suggestions.hasMore).toBe(true);
    expect(suggestions.items).toHaveLength(8);
    expect(suggestions.items[0]?.id).toBe(done.id);
    expect(suggestions.items).toEqual((await search(writer, { q: done.key, limit: 8 })).items);
    await expect(domain.actor(editor.user.id)).rejects.toMatchObject({ code: "account_disabled" });
  });
  it("reports when PostgreSQL answers while an external index is behind", async () => {
    const lagging = createDomain(fixture.database, {
      search: {
        where: async () => ({ where: undefined, rank: sql`0`, engine: "postgres", indexing: true }),
      },
    });
    const result = await lagging.execute("search_workspace", { q: "anything" }, owner);
    expect(result).toMatchObject({ engine: "postgres", indexing: true });
    expect(await lagging.execute("suggest_workspace", { q: "anything" }, owner)).toMatchObject({
      engine: "postgres",
      indexing: true,
    });
  });
  it("lists open assigned work and recent activity only from accessible projects", async () => {
    const hidden = await domain.execute(
      "create_project",
      { key: `M${crypto.randomUUID().slice(0, 8).toUpperCase()}`, name: "Private project" },
      owner,
    );
    for (const target of [project, hidden])
      await domain.execute(
        "set_member",
        { projectId: target.id, email: "writer@example.test", role: "writer" },
        owner,
      );
    const assign = async (projectId: string, title: string, changes: Record<string, unknown>) =>
      domain.execute(
        "create_ticket",
        { projectId, title, assigneeId: writer.id, ...changes },
        owner,
      );
    const later = await assign(project.id, "Assigned later", {
      acceptanceCriteria: "Review the complete checklist",
      dueAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const sooner = await assign(project.id, "Assigned sooner", {
      dueAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await assign(project.id, "Assigned and done", { status: "done" });
    await assign(project.id, "Assigned and archived", { archived: true });
    await ticket("Unassigned");
    const elsewhere = await assign(hidden.id, "Assigned in the private project", {});
    const work = (input: Record<string, unknown>, actor = writer) =>
      domain.execute("list_my_work", input, actor);
    const all = await work({ sort: "due", activity: 50 });
    expect(all.items.map((row) => row.id)).toEqual([sooner.id, later.id, elsewhere.id]);
    expect(all.total).toBe(3);
    // The same first number exists in both projects, so the UUID decides the tie.
    const byNumber = await work({ sort: "number" });
    const start = await work({ sort: "number", limit: 1, continuation: "start" });
    const rest = await Promise.all(
      (start.continuations ?? []).map((continuation, i) =>
        work({ sort: "number", limit: 1, offset: i + 1, continuation }),
      ),
    );
    expect([start, ...rest].flatMap((p) => p.items.map((t) => t.id))).toEqual(
      byNumber.items.map((t) => t.id),
    );
    const compact = await work({ q: "complete checklist", view: "list", activity: 50 });
    const { description: _body, acceptanceCriteria: _criteria, ...expected } = later;
    expect(compact).toEqual({
      items: [{ ...expected, unreadCommentCount: 0 }],
      total: 1,
      activity: all.activity,
    });
    expect(all.activity.some((event) => event.projectId === hidden.id)).toBe(true);
    // Batches report the full total so clients can fetch every page.
    const batch = await work({ sort: "due", limit: 2, offset: 2 });
    expect([batch.items.map((row) => row.id), batch.total]).toEqual([[elsewhere.id], 3]);
    expect(batch.activity).toEqual([]);
    expect((await work({ q: "sooner" })).items.map((row) => row.id)).toEqual([sooner.id]);
    // The workspace filter narrows the listing; it does not grant access.
    expect((await work({ workspaceId: crypto.randomUUID() })).total).toBe(0);
    const bound = await domain.actor(writer.id, {
      ownerId: "credential",
      scopes: ["read"],
      projectIds: [project.id],
    });
    expect((await work({ activity: 50 }, bound)).total).toBe(2);
    expect(
      (await work({ activity: 50 }, bound)).activity.every(
        (event) => event.projectId === project.id,
      ),
    ).toBe(true);
    expect(await work({ activity: 50 }, outsider)).toEqual({ items: [], total: 0, activity: [] });
    // Revoking membership removes that project's tickets, counts, and activity at once.
    await domain.execute(
      "set_member",
      { projectId: hidden.id, email: "writer@example.test", role: null },
      owner,
    );
    await expect(
      work({ sort: "number", limit: 1, offset: 1, continuation: start.continuations?.[0] }),
    ).rejects.toMatchObject({ code: "stale_continuation" });
    const revoked = await work({ sort: "due", activity: 50 });
    expect([revoked.items.map((row) => row.id), revoked.total]).toEqual([[sooner.id, later.id], 2]);
    expect(revoked.activity.some((event) => event.projectId === hidden.id)).toBe(false);
  });
  it("bounds each continuation plan and carries the original count through the last page", async () => {
    await seedBlockers(132);
    const base = { projectId: project.id, sort: "number" as const, limit: 1 };
    const read = (offset: number, continuation: string) =>
      domain.execute("list_tickets", { ...base, offset, continuation }, owner);
    const first = await read(0, "start");
    expect(first.continuations).toHaveLength(64);
    const second = await read(64, requireRow(first.continuations?.at(-1)));
    expect(second.items.map((row) => row.number)).toEqual([65]);
    expect(second.continuations).toHaveLength(64);
    const third = await read(128, requireRow(second.continuations?.at(-1)));
    expect(third.continuations).toHaveLength(3);
    const last = await read(131, requireRow(third.continuations?.at(-1)));
    expect(last.items.map((row) => row.number)).toEqual([132]);
    expect([first, second, third, last].map((page) => page.total)).toEqual([132, 132, 132, 132]);
  });
  it("seeks every page in stable server order including ties, nulls and relevance", async () => {
    const base = { projectId: project.id, view: "list" as const };
    const empty = await domain.execute("list_tickets", { ...base, continuation: "start" }, owner);
    expect(empty).toEqual({ items: [], total: 0, continuations: [] });
    for (let n = 0; n < 7; n++) {
      await domain.execute(
        "create_ticket",
        {
          projectId: project.id,
          title: n < 3 ? "Find this" : "Other",
          description: "Find this",
          priority: n % 2 ? "low" : "high",
          dueAt: n < 3 ? "2026-03-04T00:00:00Z" : null,
          labels: n % 2 ? ["x"] : [],
          assigneeId: n % 2 ? owner.id : null,
        },
        owner,
      );
    }
    for (const sort of [
      "manual",
      "number",
      "priority",
      "title",
      "created",
      "updated",
      "status",
      "assignee",
      "difficulty",
      "kind",
      "labels",
      "due",
      "start",
      undefined,
    ] as const) {
      for (const order of ["asc", "desc"] as const) {
        const input = { ...base, order, ...(sort ? { sort } : { q: "Find" }) };
        const all = await domain.execute("list_tickets", input, owner);
        expect(all).not.toHaveProperty("continuations");
        const first = await domain.execute(
          "list_tickets",
          { ...input, limit: 2, continuation: "start" },
          owner,
        );
        expect(first.continuations).toHaveLength(3);
        const rest = await Promise.all(
          (first.continuations ?? []).map((continuation, i) =>
            domain.execute(
              "list_tickets",
              { ...input, limit: 2, offset: 2 * (i + 1), continuation },
              owner,
            ),
          ),
        );
        expect(rest.map((p) => p.total)).toEqual([7, 7, 7]);
        expect([first, ...rest].flatMap((p) => p.items.map((t) => t.id))).toEqual(
          all.items.map((t) => t.id),
        );
      }
    }
  });
  it("invalidates assignee continuations only for renames in the filtered list", async () => {
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    for (const assigneeId of [writer.id, owner.id, writer.id, null])
      await domain.execute(
        "create_ticket",
        { projectId: project.id, title: "Assignment", assigneeId },
        owner,
      );
    const input = { projectId: project.id, sort: "assignee" as const, limit: 2 };
    const start = () => domain.execute("list_tickets", { ...input, continuation: "start" }, owner);
    const first = await start();
    const filtered = { ...input, assigneeIdNot: [owner.id] };
    const unaffected = await domain.execute(
      "list_tickets",
      { ...filtered, continuation: "start" },
      owner,
    );
    expect(first.items.map((t) => t.assigneeId)).toEqual([owner.id, writer.id]);
    const rename = (name: string) =>
      fixture.database.db.update(user).set({ name }).where(eq(user.id, owner.id));
    try {
      // The display name moves across the boundary without a project event. The old
      // page would still contain two rows, but lose the unassigned one.
      await rename("Zulu");
      await expect(
        domain.execute(
          "list_tickets",
          { ...input, offset: 2, continuation: requireRow(first.continuations?.[0]) },
          owner,
        ),
      ).rejects.toMatchObject({ code: "stale_continuation" });
      const tail = await domain.execute(
        "list_tickets",
        { ...filtered, offset: 2, continuation: requireRow(unaffected.continuations?.[0]) },
        owner,
      );
      expect(tail.items.map((row) => row.assigneeId)).toEqual([null]);
      const fresh = await start();
      const last = await domain.execute(
        "list_tickets",
        { ...input, offset: 2, continuation: requireRow(fresh.continuations?.[0]) },
        owner,
      );
      expect([...fresh.items, ...last.items].map((t) => t.assigneeId)).toEqual([
        writer.id,
        writer.id,
        owner.id,
        null,
      ]);
    } finally {
      await rename("Owner");
    }
  });
  it("rejects stale boundaries and rechecks access on each continuation", async () => {
    await createTitled("one", "two", "three");
    const grant = (role: "reader" | null) =>
      domain.execute(
        "set_member",
        { projectId: project.id, email: "writer@example.test", role },
        owner,
      );
    await grant("reader");
    const base = {
      projectId: project.id,
      sort: "manual" as const,
      limit: 1,
      view: "list" as const,
    };
    const start = async () =>
      requireRow(
        (await domain.execute("list_tickets", { ...base, continuation: "start" }, writer))
          .continuations?.[0],
      );
    const continuation = await start();
    const next = { ...base, offset: 1, continuation };
    for (const args of [
      { ...next, order: "desc" },
      { ...next, q: "three" },
      { ...next, offset: 2 },
      { ...next, continuation: "garbage" },
    ]) {
      await expect(domain.execute("list_tickets", args, writer)).rejects.toMatchObject({
        code: "stale_continuation",
      });
    }
    await expect(domain.execute("list_tickets", next, owner)).rejects.toMatchObject({
      code: "stale_continuation",
    });
    await projectTicket((await otherProject()).id, "Unrelated");
    expect(
      (await domain.execute("list_tickets", next, writer)).items.map((row) => row.title),
    ).toEqual(["two"]);
    const added = await ticket("later");
    await expect(domain.execute("list_tickets", next, writer)).rejects.toMatchObject({
      code: "stale_continuation",
    });
    const fresh = await start();
    await domain.execute(
      "delete_ticket",
      { projectId: project.id, ticketId: added.id, expectedVersion: 1 },
      owner,
    );
    await expect(
      domain.execute("list_tickets", { ...next, continuation: fresh }, writer),
    ).rejects.toMatchObject({ code: "stale_continuation" });
    const beforeMove = await start();
    const [a, b] = (
      await domain.execute("list_tickets", { projectId: project.id, sort: "manual" }, owner)
    ).items;
    await domain.execute(
      "move_ticket",
      {
        projectId: project.id,
        ticketId: requireRow(b).id,
        before: requireRow(a).id,
        expectedVersion: 1,
      },
      owner,
    );
    await expect(
      domain.execute("list_tickets", { ...next, continuation: beforeMove }, writer),
    ).rejects.toMatchObject({ code: "stale_continuation" });
    const last = await start();
    await grant(null);
    await expect(
      domain.execute("list_tickets", { ...next, continuation: last }, writer),
    ).rejects.toMatchObject({ status: 404 });
  });
  it("stores due dates and filters and sorts by them", async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString(),
      late = new Date(Date.now() - 86_400_000).toISOString();
    const dated = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Due soon", dueAt: soon },
      owner,
    );
    expect(dated.dueAt).toBe(soon);
    const overdue = await ticket("Overdue");
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: overdue.id,
        expectedVersion: overdue.version,
        changes: { dueAt: late },
      },
      owner,
    );
    await ticket("Undated");
    const list = (filter: Record<string, unknown>) =>
      domain
        .execute("list_tickets", { projectId: project.id, ...filter }, owner)
        .then((page) => ({ titles: page.items.map((row) => row.title), total: page.total }));
    expect(await list({ due: "overdue" })).toEqual({ titles: ["Overdue"], total: 1 });
    expect(await list({ due: "today" })).toEqual({ titles: ["Due soon"], total: 1 });
    expect(await list({ due: "week" })).toEqual({ titles: ["Due soon"], total: 1 });
    expect(await list({ due: "none" })).toEqual({ titles: ["Undated"], total: 1 });
    expect((await list({ sort: "due" })).titles).toEqual(["Overdue", "Due soon", "Undated"]);
    expect((await list({ sort: "due", order: "desc" })).titles).toEqual([
      "Due soon",
      "Overdue",
      "Undated",
    ]);
    expect((await list({ sort: "number", order: "desc" })).titles).toEqual([
      "Undated",
      "Overdue",
      "Due soon",
    ]);
    expect((await list({ assigneeId: "none" })).total).toBe(3);
    expect((await list({ assigneeId: owner.id })).total).toBe(0);
    const finished = await ticket("Finished");
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: finished.id,
        expectedVersion: finished.version,
        changes: { status: "done", dueAt: new Date(Date.now() + 60_000).toISOString() },
      },
      owner,
    );
    const listed = await domain.execute("list_projects", {}, owner);
    // Rollups count unarchived tickets; the next due date is the soonest upcoming open one.
    expect(listed.find((entry) => entry.id === project.id)).toMatchObject({
      openTickets: 3,
      overdueTickets: 1,
      closedTickets: 1,
      nextDueAt: soon,
    });
    expect(await list({ limit: 1, offset: 5 })).toEqual({ titles: [], total: 4 });
  });
  const projectTicket = (projectId: string, title: string) =>
    domain.execute(
      "create_ticket",
      {
        projectId,
        title,
        description: "Implement the described behavior.",
        acceptanceCriteria: "The regression is covered and checks pass.",
        difficulty: "med",
        automationReady: true,
      },
      owner,
    );
  const otherProject = async (workspaceId?: string) =>
    domain.execute(
      "create_project",
      {
        ...(workspaceId ? { workspaceId } : {}),
        key: `K${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        name: "Other project",
      },
      owner,
    );
  it("relates, orders, and announces tickets across projects and workspaces", async () => {
    const sibling = await otherProject(),
      space = await domain.execute(
        "create_workspace",
        { name: "Elsewhere", slug: `elsewhere-${crypto.randomUUID().slice(0, 8)}` },
        owner,
      ),
      far = await otherProject(space.id);
    const dependent = await ticket("Dependent here"),
      blocker = await projectTicket(sibling.id, "Blocker in a sibling project"),
      distant = await projectTicket(far.id, "Work in another workspace");
    const cursors = await Promise.all(
      [project, sibling].map(async (item) => (await domain.readEvents(owner, 0n, item.id)).cursor),
    );
    // The current ticket is blocked by a ticket of another project.
    const edge = await domain.execute(
      "add_relation",
      {
        projectId: project.id,
        ticketId: dependent.id,
        targetId: blocker.id,
        type: "blocks",
        direction: "incoming",
      },
      owner,
    );
    expect(edge).toMatchObject({ sourceId: blocker.id, targetId: dependent.id });
    for (const [index, item] of [project, sibling].entries())
      expect(
        (await domain.readEvents(owner, cursors[index]!, item.id)).items.map((event) => [
          event.type,
          event.ticketId,
        ]),
      ).toEqual([["relation.added", item.id === project.id ? dependent.id : blocker.id]]);
    for (const [projectId, ticketId] of [
      [project.id, dependent.id],
      [sibling.id, blocker.id],
    ])
      expect(await domain.execute("list_relations", { projectId, ticketId }, owner)).toEqual([
        expect.objectContaining({
          id: edge.id,
          sourceKey: blocker.key,
          sourceTitle: blocker.title,
          sourceProjectId: sibling.id,
          sourceProjectKey: sibling.key,
          targetKey: dependent.key,
          targetTitle: dependent.title,
          targetProjectId: project.id,
          targetProjectKey: project.key,
          restricted: false,
        }),
      ]);
    const eligible = async () =>
      (await domain.execute("list_eligible_tickets", { projectId: project.id }, owner)).items.find(
        (item) => item.ticket.id === dependent.id,
      )?.readiness;
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: dependent.id }, owner))
        .readiness,
    ).toMatchObject({ ready: false, reasons: [{ code: "dependency", ticketId: blocker.id }] });
    expect(await eligible()).toMatchObject({ ready: false });
    // A new ticket can name a blocker in another workspace, by key or ID, and join an Epic in the
    // same write; each project's feed records its side of the one edge.
    const prerequisite = await projectTicket(far.id, "Prerequisite in another workspace"),
      epic = await domain.execute(
        "create_epic",
        { workspaceId: project.workspaceId, title: "Follow-ups" },
        owner,
      );
    const feeds = await Promise.all(
      [project, far].map(async (item) => (await domain.readEvents(owner, 0n, item.id)).cursor),
    );
    const followUp = await domain.execute(
      "create_ticket",
      {
        projectId: project.id,
        title: "Follow-up created with its blocker",
        description: "Implement the described behavior.",
        acceptanceCriteria: "The regression is covered and checks pass.",
        difficulty: "low",
        automationReady: true,
        epicId: epic.id,
        blockedBy: [prerequisite.key, prerequisite.id],
      },
      owner,
    );
    expect(followUp).toMatchObject({ epicId: epic.id, automationReady: true });
    for (const [index, item] of [project, far].entries())
      expect(
        (await domain.readEvents(owner, feeds[index]!, item.id)).items.map((event) => [
          event.type,
          event.ticketId,
        ]),
      ).toEqual(
        item.id === project.id
          ? [
              ["ticket.created", followUp.id],
              ["relation.added", followUp.id],
            ]
          : [["relation.added", prerequisite.id]],
      );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: followUp.id }, owner))
        .readiness,
    ).toMatchObject({ ready: false, reasons: [{ code: "dependency", ticketId: prerequisite.id }] });
    // A cycle through a third project in another workspace, named by its key, is still a cycle.
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: dependent.id, targetId: distant.key, type: "blocks" },
      owner,
    );
    await expect(
      domain.execute(
        "add_relation",
        { projectId: far.id, ticketId: distant.id, targetId: blocker.id, type: "blocks" },
        owner,
      ),
    ).rejects.toMatchObject({ code: "dependency_cycle" });
    await domain.execute(
      "update_ticket",
      {
        projectId: sibling.id,
        ticketId: blocker.id,
        expectedVersion: blocker.version,
        changes: { status: "done" },
      },
      owner,
    );
    expect(await eligible()).toEqual({ ready: true, reasons: [] });
    // Either side's project can remove the edge, and both hear about it.
    const before = (await domain.readEvents(owner, 0n, project.id)).cursor;
    await domain.execute("remove_relation", { projectId: sibling.id, relationId: edge.id }, owner);
    expect(
      (await domain.readEvents(owner, before, project.id)).items.map((event) => event.type),
    ).toEqual(["relation.removed"]);
    expect(
      await domain.execute(
        "list_relations",
        { projectId: project.id, ticketId: dependent.id },
        owner,
      ),
    ).toEqual([expect.objectContaining({ targetId: distant.id })]);
    // Deleting the other side, alone or with its whole project, tells this project the edge went.
    const severed = async (remove: () => Promise<unknown>) => {
      const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
      await remove();
      expect(
        (await domain.readEvents(owner, cursor, project.id)).items.map((event) => [
          event.type,
          event.ticketId,
        ]),
      ).toEqual([["relation.removed", dependent.id]]);
      expect(
        await domain.execute(
          "list_relations",
          { projectId: project.id, ticketId: dependent.id },
          owner,
        ),
      ).toEqual([]);
    };
    await severed(() =>
      domain.execute(
        "delete_ticket",
        { projectId: far.id, ticketId: distant.id, expectedVersion: distant.version },
        owner,
      ),
    );
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: dependent.id, targetId: blocker.id, type: "related" },
      owner,
    );
    await severed(() =>
      domain.execute(
        "delete_project",
        { projectId: sibling.id, expectedVersion: sibling.version, confirmKey: sibling.key },
        owner,
      ),
    );
  });
  it("hides a cross-project relation's far side from callers who cannot read it", async () => {
    const sibling = await otherProject();
    const current = await ticket("Visible here"),
      hidden = await projectTicket(sibling.id, "Private elsewhere");
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const bound = await domain.actor(owner.id, {
      ownerId: "bound-relation-credential",
      scopes: ["read", "write"],
      projectIds: [project.id],
    });
    const total = async () =>
      (await domain.execute("list_tickets", { projectId: project.id }, owner)).total;
    const blockedBy = [...(await seedBlockers(199)), hidden.id];
    const before = await total();
    for (const caller of [writer, bound]) {
      await expect(
        domain.execute(
          "add_relation",
          { projectId: project.id, ticketId: current.id, targetId: hidden.id, type: "related" },
          caller,
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      // Naming an unreadable blocker at creation creates nothing.
      await expect(
        domain.execute(
          "create_ticket",
          { projectId: project.id, title: "Blocked by the unknown", blockedBy },
          caller,
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
    expect(await total()).toBe(before);
    expect(
      await domain.execute(
        "list_relations",
        { projectId: project.id, ticketId: current.id },
        owner,
      ),
    ).toEqual([]);
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: current.id, targetId: hidden.id, type: "blocks" },
      owner,
    );
    for (const caller of [writer, bound]) {
      const [relation] = await domain.execute(
        "list_relations",
        { projectId: project.id, ticketId: current.id },
        caller,
      );
      expect(relation).toMatchObject({
        sourceKey: current.key,
        sourceTitle: current.title,
        targetKey: hidden.key,
        restricted: true,
      });
      expect(relation).not.toHaveProperty("targetTitle");
      expect(relation).not.toHaveProperty("targetProjectKey");
    }
    // Reading the other project lets a writer depend on its tickets, never constrain them.
    await domain.execute(
      "set_member",
      { projectId: sibling.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    const mine = await ticket("Depends on the other project"),
      theirs = await projectTicket(sibling.id, "Owned by the other project");
    const [constraining] = await domain.execute(
      "list_relations",
      { projectId: project.id, ticketId: current.id },
      writer,
    );
    for (const [name, input] of [
      ["remove_relation", { projectId: project.id, relationId: constraining!.id }],
      [
        "add_relation",
        { projectId: project.id, ticketId: mine.id, targetId: theirs.id, type: "blocks" },
      ],
      [
        "add_relation",
        {
          projectId: project.id,
          ticketId: mine.id,
          targetId: theirs.id,
          type: "duplicate",
          direction: "incoming",
        },
      ],
    ] as const)
      await expect(domain.execute(name, input, writer)).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
      });
    const dependency = await domain.execute(
      "add_relation",
      {
        projectId: project.id,
        ticketId: mine.id,
        targetId: theirs.id,
        type: "blocks",
        direction: "incoming",
      },
      writer,
    );
    const created = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Created after theirs", blockedBy: [theirs.key] },
      writer,
    );
    expect(
      await domain.execute(
        "list_relations",
        { projectId: project.id, ticketId: created.id },
        writer,
      ),
    ).toEqual([
      expect.objectContaining({ type: "blocks", sourceId: theirs.id, targetId: created.id }),
    ]);
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: mine.id, targetId: theirs.id, type: "related" },
      writer,
    );
    await domain.execute(
      "remove_relation",
      { projectId: project.id, relationId: dependency.id },
      writer,
    );
    expect(
      (
        await domain.execute(
          "list_relations",
          { projectId: sibling.id, ticketId: theirs.id },
          owner,
        )
      )
        .map((relation) => relation.type)
        .toSorted(),
    ).toEqual(["blocks", "related"]);
  });
  it("accepts only one direction of racing cross-project blockers", async () => {
    const other = await otherProject();
    const a = await ticket(),
      b = await projectTicket(other.id, "Other ticket");
    const block = (source: typeof a, target: typeof a) =>
      domain.execute(
        "add_relation",
        {
          projectId: source.projectId,
          ticketId: source.id,
          targetId: target.id,
          type: "blocks",
        },
        owner,
      );
    const race = await Promise.allSettled([block(a, b), block(b, a)]);
    expect(race.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "dependency_cycle" } },
    ]);
    expect(
      await domain.execute("list_relations", { projectId: project.id, ticketId: a.id }, owner),
    ).toHaveLength(1);
  });
  it("rejects cycles across blockers and parent relationships and explains readiness", async () => {
    const first = await ticket(),
      second = await ticket("Dependent ticket");
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: first.id, targetId: second.id, type: "blocks" },
      owner,
    );
    await expect(
      domain.execute(
        "add_relation",
        { projectId: project.id, ticketId: second.id, targetId: first.id, type: "blocks" },
        owner,
      ),
    ).rejects.toMatchObject({ code: "dependency_cycle" });
    await expect(
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: second.id,
          expectedVersion: 1,
          changes: { parentId: first.id },
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "dependency_cycle" });
    // A new child blocked by its own parent, or by a missing ticket, leaves no ticket or event.
    const blockers = await seedBlockers(199);
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    await expect(
      domain.execute(
        "create_ticket",
        {
          projectId: project.id,
          title: "Waits on its parent",
          parentId: first.id,
          blockedBy: [...blockers, first.id],
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "dependency_cycle" });
    await expect(
      domain.execute(
        "create_ticket",
        {
          projectId: project.id,
          title: "Waits on nothing",
          blockedBy: [first.id, `${project.key}-999`],
        },
        owner,
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect((await domain.readEvents(owner, cursor, project.id)).items).toEqual([]);
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(
      2 + blockers.length,
    );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: second.id }, owner))
        .readiness,
    ).toMatchObject({ ready: false, reasons: [{ code: "dependency", ticketId: first.id }] });
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: first.id,
        expectedVersion: 1,
        changes: { status: "done" },
      },
      owner,
    );
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: second.id }, owner))
        .readiness.ready,
    ).toBe(true);
  });
  it.each([86400, 1800, 172800, 60])(
    "enforces the configured claim lease cap for acquisition and renewal: %s",
    async (maximum) => {
      const configured = createDomain(fixture.database, { claimMaxLeaseSeconds: maximum });
      const current = await ticket();
      const worker = await domain.actor(owner.id, {
        ownerId: "lease-policy-worker",
        scopes: ["read", "claim"],
      });
      const input = { projectId: project.id, ticketId: current.id };
      const acquire = { ...input, expectedVersion: 1, workerId: "lease-policy-worker" };
      await expect(
        configured.execute("claim_ticket", { ...acquire, leaseSeconds: maximum + 1 }, worker),
      ).rejects.toMatchObject({ code: "validation_error" });
      const started = Date.now();
      const claim = await configured.execute(
        "claim_ticket",
        { ...acquire, leaseSeconds: maximum },
        worker,
      );
      expect(new Date(claim.expiresAt).getTime()).toBeGreaterThanOrEqual(started + maximum * 1000);
      const renew = { ...input, claimId: claim.id };
      await expect(
        configured.execute("renew_claim", { ...renew, leaseSeconds: maximum + 1 }, worker),
      ).rejects.toMatchObject({ code: "validation_error" });
      const renewed = await configured.execute(
        "renew_claim",
        { ...renew, leaseSeconds: maximum },
        worker,
      );
      expect(new Date(renewed.expiresAt).getTime()).toBeGreaterThanOrEqual(
        started + maximum * 1000,
      );
      const defaultStart = Date.now();
      const boundedDefault = await configured.execute("renew_claim", renew, worker);
      expect(new Date(boundedDefault.expiresAt).getTime()).toBeGreaterThanOrEqual(
        defaultStart + Math.min(300, maximum) * 1000,
      );
      expect(new Date(boundedDefault.expiresAt).getTime()).toBeLessThanOrEqual(
        Date.now() + Math.min(300, maximum) * 1000,
      );
      await configured.execute("release_claim", renew, worker);
      const reset = await domain.execute(
        "update_ticket",
        { ...input, expectedVersion: 2, changes: { status: "todo" } },
        owner,
      );
      const omitted = await configured.execute(
        "claim_ticket",
        { ...acquire, expectedVersion: reset.version },
        worker,
      );
      expect(new Date(omitted.expiresAt).getTime()).toBeLessThanOrEqual(
        Date.now() + Math.min(300, maximum) * 1000,
      );
    },
  );
  it.each([
    ["without a version", {}],
    ["at the current version", { expectedVersion: 1 }],
  ])(
    "claims a ticket named by its keys %s and returns what get_ticket reads next",
    async (_, form) => {
      const current = await ticket();
      const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
      const input = { projectId: project.key, ticketId: current.key };
      const claimed = await domain.execute(
        "claim_ticket",
        { ...input, ...form, workerId: "one-call-worker" },
        owner,
      );
      const { ticket: claimedTicket, ...claim } = claimed;
      const read = await domain.execute("get_ticket", input, owner);
      expect(claim).toEqual(read.claim);
      expect(claimedTicket).toEqual(read.ticket);
      expect(claimedTicket).toMatchObject({
        id: current.id,
        status: "in_progress",
        claimRequired: true,
        version: current.version + 1,
        description: current.description,
        acceptanceCriteria: current.acceptanceCriteria,
      });
      const events = (await domain.readEvents(owner, cursor, project.id)).items;
      expect(
        events.filter((event) => event.type === "ticket.claimed").map((event) => event.data),
      ).toEqual([
        {
          claimId: claim.id,
          workerId: "one-call-worker",
          version: current.version + 1,
          key: current.key,
          title: current.title,
          source: { id: owner.id, kind: "session" },
        },
      ]);
    },
  );
  it("refuses a claim at a stale version", async () => {
    const current = await ticket();
    await domain.execute(
      "update_ticket",
      {
        projectId: project.id,
        ticketId: current.id,
        expectedVersion: 1,
        changes: { priority: "high" },
      },
      owner,
    );
    await expect(
      domain.execute(
        "claim_ticket",
        {
          projectId: project.id,
          ticketId: current.id,
          expectedVersion: 1,
          workerId: "stale-worker",
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict", details: { currentVersion: 2 } });
  });
  it.each([
    [
      "held",
      async (id: string) => {
        await domain.execute(
          "update_ticket",
          {
            projectId: project.id,
            ticketId: id,
            expectedVersion: 1,
            changes: { holdReason: "Waiting on a decision" },
          },
          owner,
        );
      },
      ["hold"],
    ],
    [
      "blocked",
      async (id: string) => {
        const blocker = await ticket("An open blocker");
        await domain.execute(
          "add_relation",
          { projectId: project.id, ticketId: blocker.id, targetId: id, type: "blocks" },
          owner,
        );
      },
      ["dependency"],
    ],
    [
      "already claimed",
      async (id: string) => {
        await domain.execute(
          "claim_ticket",
          { projectId: project.id, ticketId: id, workerId: "first-worker" },
          owner,
        );
      },
      ["not_open", "claimed"],
    ],
    [
      "not in To do",
      async (id: string) => {
        await domain.execute(
          "update_ticket",
          {
            projectId: project.id,
            ticketId: id,
            expectedVersion: 1,
            changes: { status: "in_review" },
          },
          owner,
        );
      },
      ["not_open"],
    ],
  ])(
    "refuses a version-less claim of a %s ticket with its readiness reasons",
    async (_, setUp, codes) => {
      const current = await ticket();
      await setUp(current.id);
      const refused: unknown = await domain
        .execute(
          "claim_ticket",
          { projectId: project.id, ticketId: current.id, workerId: "late-worker" },
          owner,
        )
        .catch((error: unknown) => error);
      expect(refused).toMatchObject({
        status: 409,
        code: "not_ready",
        details: {
          ready: false,
          reasons: codes.map((code) => expect.objectContaining({ code })),
        },
      });
    },
  );
  it("lets one of two concurrent version-less claims win", async () => {
    const current = await ticket();
    const outcomes = await Promise.allSettled(
      ["worker-a", "worker-b"].map((workerId) =>
        domain.execute(
          "claim_ticket",
          { projectId: project.id, ticketId: current.id, workerId },
          owner,
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      reason: { code: "not_ready" },
    });
  });
  it("replays a claim receipt, including one recorded before claims returned their ticket", async () => {
    const current = await ticket();
    const request = {
      projectId: project.id,
      ticketId: current.id,
      workerId: "retrying-worker",
      requestId: crypto.randomUUID(),
    };
    const claimed = await domain.execute("claim_ticket", request, owner);
    expect(await domain.execute("claim_ticket", request, owner)).toEqual(claimed);
    await fixture.database.pool.query(
      "UPDATE mutation_receipts SET result = result - 'ticket' WHERE request_id = $1",
      [request.requestId],
    );
    expect(await domain.execute("claim_ticket", request, owner)).toEqual(claimed);
  });
  it("lets claim-authorized writers recover expired ownership without administrator access", async () => {
    const current = await ticket();
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const worker = await domain.actor(writer.id, {
      ownerId: "recovery-worker",
      scopes: ["read", "write", "claim"],
    });
    const input = { projectId: project.id, ticketId: current.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "old-worker" },
      owner,
    );
    const recovery = {
      ...input,
      claimId: claim.id,
      reason: "Confirmed the old worker has stopped",
      confirmedStopped: true as const,
    };
    await expect(domain.execute("recover_claim", recovery, worker)).rejects.toMatchObject({
      code: "claim_not_expired",
    });
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
      [claim.id],
    );
    const withoutClaimScope = await domain.actor(writer.id, {
      ownerId: "no-claim",
      scopes: ["read", "write"],
    });
    await expect(
      domain.execute("recover_claim", recovery, withoutClaimScope),
    ).rejects.toMatchObject({ code: "insufficient_scope" });
    await expect(domain.execute("recover_claim", recovery, outsider)).rejects.toMatchObject({
      status: 404,
    });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    await expect(domain.execute("recover_claim", recovery, worker)).rejects.toMatchObject({
      status: 403,
    });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await expect(
      domain.execute("recover_claim", { ...recovery, confirmedStopped: false }, worker),
    ).rejects.toThrow("confirmedStopped");
    const requestId = crypto.randomUUID();
    expect(await domain.execute("recover_claim", { ...recovery, requestId }, worker)).toEqual({
      ok: true,
    });
    expect(await domain.execute("recover_claim", { ...recovery, requestId }, worker)).toEqual({
      ok: true,
    });
    const read = await domain.execute("get_ticket", input, owner);
    expect(read.claim).toBeNull();
    expect(read.ticket.claimRequired).toBe(false);
    expect(read.ticket.status).toBe("in_progress");
    await expect(
      domain.execute("renew_claim", { ...input, claimId: claim.id }, owner),
    ).rejects.toMatchObject({ status: 404 });
    const activity = await domain.execute("list_activity", input, owner);
    expect(activity.items.filter((event) => event.type === "claim.recovered")).toHaveLength(1);
    await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: 3, changes: { status: "todo" } },
      owner,
    );
    const replacement = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 4, workerId: "replacement" },
      worker,
    );
    expect(replacement.id).not.toBe(claim.id);
    await expect(
      domain.execute(
        "update_ticket",
        { ...input, expectedVersion: 5, claimId: claim.id, changes: { title: "Stale owner" } },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(
      domain.execute("renew_claim", { ...input, claimId: claim.id }, worker),
    ).rejects.toMatchObject({ status: 404 });
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
      [replacement.id],
    );
    const reschedule = { ...recovery, claimId: replacement.id, reschedule: true };
    await expect(domain.execute("recover_claim", reschedule, worker)).rejects.toThrow(
      "expectedVersion",
    );
    await expect(
      domain.execute("recover_claim", { ...reschedule, expectedVersion: 4 }, worker),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect((await domain.execute("get_ticket", input, owner)).claim?.id).toBe(replacement.id);
    const claimOnly = await domain.actor(writer.id, {
      ownerId: worker.ownerId,
      scopes: ["read", "claim"],
    });
    await domain.execute("recover_claim", { ...reschedule, expectedVersion: 5 }, claimOnly);
    const rescheduled = await domain.execute("get_ticket", input, claimOnly);
    expect(rescheduled.claim).toBeNull();
    expect(rescheduled.ticket).toMatchObject({ status: "todo", version: 6 });
    expect((await domain.execute("list_activity", input, claimOnly)).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "ticket.updated",
          data: expect.objectContaining({ version: 6, changedFields: ["status", "stateId"] }),
        }),
        expect.objectContaining({
          type: "claim.recovered",
          data: expect.objectContaining({ claimId: replacement.id, confirmedStopped: true }),
        }),
      ]),
    );
    const resumed = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 6, workerId: "resumed-worker" },
      claimOnly,
    );
    expect(resumed.id).not.toBe(replacement.id);
    await expect(
      domain.execute("renew_claim", { ...input, claimId: replacement.id }, worker),
    ).rejects.toMatchObject({ status: 404 });
  });
  it("returns an In review ticket to ordinary worker writes after recovery without reschedule", async () => {
    const current = await ticket();
    const worker = await domain.actor(owner.id, {
      ownerId: "stranded-worker",
      scopes: ["read", "write", "claim"],
    });
    const input = { projectId: project.id, ticketId: current.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "stranded-worker" },
      worker,
    );
    const review = await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: 2, claimId: claim.id, changes: { status: "in_review" } },
      worker,
    );
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
      [claim.id],
    );
    await domain.execute(
      "recover_claim",
      {
        ...input,
        claimId: claim.id,
        reason: "The worker stopped after its PR merged",
        confirmedStopped: true,
      },
      worker,
    );
    const recovered = await domain.execute("get_ticket", input, worker);
    expect(recovered).toMatchObject({
      claim: null,
      ticket: { status: "in_review", claimRequired: false, version: review.version + 1 },
    });
    await expect(
      domain.execute(
        "update_ticket",
        {
          ...input,
          expectedVersion: recovered.ticket.version,
          claimId: claim.id,
          changes: { status: "done" },
        },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    const done = await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: recovered.ticket.version, changes: { status: "done" } },
      worker,
    );
    expect(done).toMatchObject({ status: "done", claimRequired: false });
  });
  it("lifts the ownership fence of a released In review ticket without a claim ID", async () => {
    const current = await ticket();
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const worker = await domain.actor(writer.id, {
      ownerId: "released-worker",
      scopes: ["read", "write", "claim"],
    });
    const input = { projectId: project.id, ticketId: current.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "released-worker" },
      worker,
    );
    const review = await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: 2, claimId: claim.id, changes: { status: "in_review" } },
      worker,
    );
    await domain.execute("release_claim", { ...input, claimId: claim.id }, worker);
    await expect(
      domain.execute(
        "update_ticket",
        { ...input, expectedVersion: review.version, changes: { status: "done" } },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    const unversioned = {
      ...input,
      reason: "The worker released before writing Done",
      confirmedStopped: true as const,
    };
    const lift = { ...unversioned, expectedVersion: review.version };
    await expect(domain.execute("recover_claim", unversioned, worker)).rejects.toThrow(
      "expectedVersion",
    );
    await expect(
      domain.execute("recover_claim", { ...lift, expectedVersion: review.version - 1 }, worker),
    ).rejects.toMatchObject({ code: "version_conflict" });
    const withoutClaimScope = await domain.actor(writer.id, {
      ownerId: "no-claim",
      scopes: ["read", "write"],
    });
    await expect(domain.execute("recover_claim", lift, withoutClaimScope)).rejects.toMatchObject({
      status: 403,
      code: "insufficient_scope",
    });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    await expect(domain.execute("recover_claim", lift, worker)).rejects.toMatchObject({
      status: 403,
    });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    expect((await domain.execute("get_ticket", input, owner)).ticket).toMatchObject({
      claimRequired: true,
      version: review.version,
    });
    const requestId = crypto.randomUUID();
    expect(await domain.execute("recover_claim", { ...lift, requestId }, worker)).toEqual({
      ok: true,
    });
    expect(await domain.execute("recover_claim", { ...lift, requestId }, worker)).toEqual({
      ok: true,
    });
    const lifted = await domain.execute("get_ticket", input, worker);
    expect(lifted).toMatchObject({
      claim: null,
      ticket: { status: "in_review", claimRequired: false, version: review.version + 1 },
    });
    const recovered = (await domain.execute("list_activity", input, owner)).items.filter(
      (event) => event.type === "claim.recovered",
    );
    expect(recovered).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          claimId: null,
          reason: lift.reason,
          confirmedStopped: true,
        }),
      }),
    ]);
    await expect(
      domain.execute("recover_claim", { ...lift, expectedVersion: lifted.ticket.version }, worker),
    ).rejects.toMatchObject({ status: 409, code: "claim_not_required" });
    const done = await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: lifted.ticket.version, changes: { status: "done" } },
      worker,
    );
    expect(done).toMatchObject({ status: "done", claimRequired: false });
  });
  it("reschedules a ticket stranded by recovery that kept its fence without a claim ID", async () => {
    const current = await ticket();
    const worker = await domain.actor(owner.id, {
      ownerId: "stranded-worker",
      scopes: ["read", "write", "claim"],
    });
    const input = { projectId: project.id, ticketId: current.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "stranded-worker" },
      worker,
    );
    const review = await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: 2, claimId: claim.id, changes: { status: "in_review" } },
      worker,
    );
    // Recovery before KAN-56 deleted the claim row and left the fence in place.
    await fixture.database.pool.query("DELETE FROM claims WHERE id = $1", [claim.id]);
    const stranded = await domain.execute("get_ticket", input, worker);
    expect(stranded).toMatchObject({
      claim: null,
      ticket: { status: "in_review", claimRequired: true },
      readiness: { ready: false },
    });
    await expect(
      domain.execute(
        "update_ticket",
        { ...input, expectedVersion: review.version, changes: { status: "todo" } },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(
      domain.execute(
        "recover_claim",
        {
          ...input,
          claimId: claim.id,
          reason: "Recovered before the fence was lifted",
          confirmedStopped: true,
        },
        worker,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await domain.execute(
      "recover_claim",
      {
        ...input,
        reason: "Recovered before the fence was lifted",
        confirmedStopped: true,
        reschedule: true,
        expectedVersion: review.version,
      },
      worker,
    );
    const rescheduled = await domain.execute("get_ticket", input, worker);
    expect(rescheduled).toMatchObject({
      claim: null,
      ticket: { status: "todo", version: review.version + 1 },
      readiness: { ready: true },
    });
    const resumed = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: rescheduled.ticket.version, workerId: "resumed-worker" },
      worker,
    );
    expect(resumed.id).not.toBe(claim.id);
  });
  it("refuses claimless recovery while any claim row exists", async () => {
    const current = await ticket();
    const input = { projectId: project.id, ticketId: current.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "live-worker" },
      owner,
    );
    const lift = {
      ...input,
      reason: "Confirmed the old worker has stopped",
      confirmedStopped: true as const,
      expectedVersion: 2,
    };
    for (const expired of [false, true]) {
      if (expired)
        await fixture.database.pool.query(
          "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
          [claim.id],
        );
      for (const variant of [lift, { ...lift, reschedule: true }])
        await expect(domain.execute("recover_claim", variant, owner)).rejects.toMatchObject({
          status: 409,
          code: "claim_conflict",
          details: { claimId: claim.id },
        });
      const read = await domain.execute("get_ticket", input, owner);
      expect(read.claim?.id).toBe(claim.id);
      expect(read.ticket).toMatchObject({
        status: "in_progress",
        claimRequired: true,
        version: 2,
      });
    }
  });
  it("requires scoped project management to cancel live ownership", async () => {
    const ticketRow = await ticket();
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const input = { projectId: project.id, ticketId: ticketRow.id };
    const claim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 1, workerId: "stopped-worker", leaseSeconds: 86400 },
      owner,
    );
    const recover = {
      ...input,
      claimId: claim.id,
      reason: "Confirmed the old worker has stopped",
      confirmedStopped: true as const,
      cancelActive: true,
    };
    const writerWithAdminScope = await domain.actor(writer.id, {
      ownerId: "writer-key",
      scopes: ["read", "claim", "admin"],
    });
    const adminWithoutAdminScope = await domain.actor(owner.id, {
      ownerId: "limited-admin-key",
      scopes: ["read", "claim"],
    });
    for (const denied of [writerWithAdminScope, adminWithoutAdminScope])
      await expect(domain.execute("recover_claim", recover, denied)).rejects.toMatchObject({
        code: "forbidden",
      });
    expect((await domain.execute("get_ticket", input, owner)).claim?.id).toBe(claim.id);
    expect(await domain.execute("recover_claim", recover, owner)).toEqual({ ok: true });
    const recovered = await domain.execute("get_ticket", input, owner);
    expect(recovered.claim).toBeNull();
    expect(recovered.ticket).toMatchObject({
      status: "in_progress",
      claimRequired: false,
      version: 3,
    });
  });
  it("coordinates competing workers and fences old ownership after recovery", async () => {
    const current = await ticket();
    const workers = [
      await domain.actor(owner.id, { ownerId: "worker-a", scopes: ["read", "write", "claim"] }),
      await domain.actor(owner.id, { ownerId: "worker-b", scopes: ["read", "write", "claim"] }),
    ];
    const outcomes = await Promise.allSettled(
      workers.map((actor, index) =>
        domain.execute(
          "claim_ticket",
          {
            projectId: project.id,
            ticketId: current.id,
            expectedVersion: 1,
            workerId: `worker-${index}`,
          },
          actor,
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const claim = (
      await domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, owner)
    ).claim!;
    await fixture.database.pool.query(
      "UPDATE claims SET expires_at = now() - interval '1 second' WHERE id = $1",
      [claim.id],
    );
    const owningWorker = claim.workerId === "worker-0" ? workers[0]! : workers[1]!;
    await expect(
      domain.execute(
        "release_claim",
        { projectId: project.id, ticketId: current.id, claimId: claim.id },
        owningWorker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(
      domain.execute(
        "claim_ticket",
        {
          projectId: project.id,
          ticketId: current.id,
          expectedVersion: 2,
          workerId: "replacement",
        },
        workers[1]!,
      ),
    ).rejects.toMatchObject({ code: "not_ready" });
    await domain.execute(
      "recover_claim",
      {
        projectId: project.id,
        ticketId: current.id,
        claimId: claim.id,
        reason: "Confirmed the old worker has stopped",
        confirmedStopped: true,
      },
      owner,
    );
    await expect(
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: current.id,
          expectedVersion: 3,
          claimId: claim.id,
          changes: { status: "done" },
        },
        workers[0]!,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(
      domain.execute(
        "add_evidence",
        {
          projectId: project.id,
          ticketId: current.id,
          claimId: claim.id,
          kind: "test",
          title: "Stale worker evidence",
          url: "https://example.test/proof",
        },
        workers[0]!,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, owner))
        .ticket.status,
    ).toBe("in_progress");
  });
  it("reports release capability for the exact live claim identity and preserves fences after release", async () => {
    const current = await ticket();
    const worker = await domain.actor(owner.id, {
      ownerId: "capability-worker",
      scopes: ["read", "write", "claim"],
    });
    const readOnly = await domain.actor(owner.id, { ownerId: worker.ownerId, scopes: ["read"] });
    const claim = await domain.execute(
      "claim_ticket",
      {
        projectId: project.id,
        ticketId: current.id,
        expectedVersion: 1,
        workerId: "capability-worker",
      },
      worker,
    );
    const input = { projectId: project.id, ticketId: current.id };
    expect((await domain.execute("get_ticket", input, owner)).canReleaseClaim).toBe(false);
    expect((await domain.execute("get_ticket", input, worker)).canReleaseClaim).toBe(true);
    expect((await domain.execute("get_ticket", input, readOnly)).canReleaseClaim).toBe(false);
    await domain.execute("release_claim", { ...input, claimId: claim.id }, worker);
    expect((await domain.execute("get_ticket", input, worker)).canReleaseClaim).toBe(false);
    await expect(
      domain.execute(
        "update_ticket",
        { ...input, expectedVersion: 2, changes: { status: "done" } },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await domain.execute(
      "update_ticket",
      { ...input, expectedVersion: 2, changes: { status: "todo" } },
      owner,
    );
    const humanClaim = await domain.execute(
      "claim_ticket",
      { ...input, expectedVersion: 3, workerId: "manual owner" },
      owner,
    );
    expect((await domain.execute("get_ticket", input, owner)).canReleaseClaim).toBe(true);
    await domain.execute("release_claim", { ...input, claimId: humanClaim.id }, owner);
  });
  it("enforces project membership, credential scopes, and access on idempotent replay", async () => {
    const current = await ticket();
    await expect(
      domain.execute("get_ticket", { projectId: project.id, ticketId: current.id }, outsider),
    ).rejects.toMatchObject({ status: 404 });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    await expect(
      domain.execute(
        "update_ticket",
        {
          projectId: project.id,
          ticketId: current.id,
          expectedVersion: 1,
          changes: { title: "Forbidden" },
        },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    const readOnly = await domain.actor(owner.id, {
      ownerId: "read-only",
      scopes: ["read"],
      projectIds: [project.id],
    });
    await expect(
      domain.execute("create_ticket", { projectId: project.id, title: "Forbidden" }, readOnly),
    ).rejects.toMatchObject({ status: 403 });
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const input = {
      projectId: project.id,
      title: "Writer's ticket",
      requestId: crypto.randomUUID(),
    };
    await domain.execute("create_ticket", input, writer);
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: null },
      owner,
    );
    await expect(domain.execute("create_ticket", input, writer)).rejects.toMatchObject({
      status: 404,
    });
  });
  it("preserves committed event order and returns permission-filtered replay", async () => {
    const snapshot = await domain.snapshot(owner, project.id);
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => ticket(`Concurrent ticket ${index}`)),
    );
    const replay = await domain.readEvents(owner, BigInt(snapshot.cursor), project.id);
    expect(replay.items).toHaveLength(12);
    expect(replay.items.map((event) => event.id)).toEqual(
      replay.items.map((event) => event.id).toSorted((a, b) => (a < b ? -1 : 1)),
    );
    expect(new Set(replay.items.map((event) => event.id.toString())).size).toBe(12);
    expect((await domain.readEvents(outsider, 0n)).items).toEqual([]);
    await expect(domain.readEvents(owner, replay.cursor + 1n, project.id)).rejects.toMatchObject({
      code: "snapshot_required",
    });
  });
  it("attributes discussion and evidence and rejects moderation by another writer", async () => {
    const current = await ticket();
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const comment = await domain.execute(
      "add_comment",
      { projectId: project.id, ticketId: current.id, body: "A reproducible observation" },
      owner,
    );
    await expect(
      domain.execute(
        "update_comment",
        { projectId: project.id, commentId: comment.id, expectedVersion: 1, body: "Rewritten" },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    const result = await domain.execute(
      "add_evidence",
      {
        projectId: project.id,
        ticketId: current.id,
        kind: "test",
        title: "Regression run",
        url: "https://example.test/result",
        outcome: "passed",
      },
      writer,
    );
    expect(result.actorId).toBe(writer.id);
    expect(
      (
        await domain.execute(
          "list_evidence",
          { projectId: project.id, ticketId: current.id },
          owner,
        )
      )[0]?.outcome,
    ).toBe("passed");
  });
  it("versions editable links separately from evidence and fences readers, stale edits, and stale workers", async () => {
    const current = await ticket();
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    const cursor = (await domain.readEvents(owner, 0n, project.id)).cursor;
    const requestId = crypto.randomUUID(),
      input = {
        projectId: project.id,
        ticketId: current.key,
        url: "https://github.com/MaudeCode/kanvil/pull/1",
        requestId,
      };
    const added = await domain.execute("add_resource", input, owner);
    expect(await domain.execute("add_resource", input, owner)).toEqual(added);
    expect(added).toMatchObject({
      ticketId: current.id,
      actorId: owner.id,
      title: "",
      provider: "GitHub",
      remoteState: null,
      remoteCheckedAt: null,
      version: 1,
    });
    for (const url of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.test/file"])
      await expect(
        domain.execute("add_resource", { projectId: project.id, ticketId: current.id, url }, owner),
      ).rejects.toThrow("Use an HTTP or HTTPS URL");
    await expect(
      domain.execute(
        "add_resource",
        { projectId: project.id, ticketId: current.id, url: "https://example.test" },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      domain.execute(
        "update_resource",
        { projectId: project.id, resourceId: added.id, expectedVersion: 1, title: "Read only" },
        writer,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      await domain.execute(
        "list_resources",
        { projectId: project.id, ticketId: current.id },
        writer,
      ),
    ).toEqual([added]);

    const titled = await domain.execute(
      "update_resource",
      { projectId: project.id, resourceId: added.id, expectedVersion: 1, title: "Release PR" },
      owner,
    );
    expect(titled).toMatchObject({ title: "Release PR", provider: "GitHub", version: 2 });
    await expect(
      domain.execute(
        "update_resource",
        { projectId: project.id, resourceId: added.id, expectedVersion: 1, title: "Stale" },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict", details: { currentVersion: 2 } });
    await fixture.database.pool.query(
      "UPDATE resources SET remote_state = 'merged', remote_checked_at = now() WHERE id = $1",
      [added.id],
    );
    const moved = await domain.execute(
      "update_resource",
      {
        projectId: project.id,
        resourceId: added.id,
        expectedVersion: 2,
        url: "https://docs.example.test/runbook",
      },
      owner,
    );
    expect(moved).toMatchObject({
      title: "Release PR",
      url: "https://docs.example.test/runbook",
      provider: null,
      remoteState: null,
      remoteCheckedAt: null,
      version: 3,
    });
    await expect(
      domain.execute(
        "delete_resource",
        { projectId: project.id, resourceId: added.id, expectedVersion: 2 },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });

    const worker = await domain.actor(owner.id, {
      ownerId: "resource-worker",
      scopes: ["read", "write", "claim"],
    });
    const claim = await domain.execute(
      "claim_ticket",
      {
        projectId: project.id,
        ticketId: current.id,
        expectedVersion: 1,
        workerId: "resource-worker",
      },
      worker,
    );
    await expect(
      domain.execute(
        "update_resource",
        { projectId: project.id, resourceId: added.id, expectedVersion: 3, title: "No claim" },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(
      domain.execute(
        "add_resource",
        { projectId: project.id, ticketId: current.id, url: "https://example.test/log" },
        worker,
      ),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await domain.execute(
      "delete_resource",
      { projectId: project.id, resourceId: added.id, expectedVersion: 3, claimId: claim.id },
      worker,
    );
    expect(
      await domain.execute(
        "list_resources",
        { projectId: project.id, ticketId: current.id },
        owner,
      ),
    ).toEqual([]);
    expect(
      await domain.execute("list_evidence", { projectId: project.id, ticketId: current.id }, owner),
    ).toEqual([]);
    expect(
      (await domain.readEvents(owner, cursor, project.id)).items
        .filter((event) => event.type.startsWith("resource."))
        .map((event) => [event.type, event.ticketId, event.data.resourceId]),
    ).toEqual([
      ["resource.added", current.id, added.id],
      ["resource.updated", current.id, added.id],
      ["resource.updated", current.id, added.id],
      ["resource.removed", current.id, added.id],
    ]);
  });

  it("opens bounded comment windows around targets or latest unread, reports row unread counts, and isolates read state across actors", async () => {
    const member = writer;
    const viewer = outsider;
    const discussionProject = await domain.execute(
      "create_project",
      { key: "DISC", name: "Discussion" },
      owner,
    );
    const foreignProject = await domain.execute(
      "create_project",
      { key: "OTHER", name: "Other" },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: discussionProject.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: discussionProject.id, email: "outsider@example.test", role: "reader" },
      owner,
    );
    const discussionTicket = await domain.execute(
      "create_ticket",
      { projectId: discussionProject.id, title: "Long discussion", assigneeId: member.id },
      owner,
    );
    const sibling = await domain.execute(
      "create_ticket",
      { projectId: discussionProject.id, title: "Quiet ticket", assigneeId: member.id },
      owner,
    );
    const foreignTicket = await domain.execute(
      "create_ticket",
      { projectId: foreignProject.id, title: "Secret ticket" },
      owner,
    );
    const foreignComment = await domain.execute(
      "add_comment",
      { projectId: foreignProject.id, ticketId: foreignTicket.id, body: "Private note" },
      owner,
    );

    // Populate 160 comments by owner (member is subscribed via assignment; viewer is unsubscribed).
    const posted: { id: string }[] = [];
    for (let index = 0; index < 160; index += 1) {
      posted.push(
        await domain.execute(
          "add_comment",
          {
            projectId: discussionProject.id,
            ticketId: discussionTicket.id,
            body: `Comment ${index + 1}`,
          },
          owner,
        ),
      );
    }
    const first = posted[0]!;
    const early = posted[4]!;
    const middle = posted[79]!;
    const distant = posted[154]!;
    const latest = posted[159]!;

    // Row unread counts arrive in list_tickets, list_my_work, and get_ticket without per-ticket reads.
    const ownerRows = await domain.execute(
      "list_tickets",
      { projectId: discussionProject.id, view: "list" as const },
      owner,
    );
    const memberRows = await domain.execute(
      "list_tickets",
      { projectId: discussionProject.id, view: "list" as const },
      member,
    );
    const viewerRows = await domain.execute(
      "list_tickets",
      { projectId: discussionProject.id, view: "list" as const },
      viewer,
    );
    expect(ownerRows.items.find((row) => row.id === discussionTicket.id)?.unreadCommentCount).toBe(
      0,
    );
    expect(memberRows.items.find((row) => row.id === discussionTicket.id)?.unreadCommentCount).toBe(
      160,
    );
    expect(memberRows.items.find((row) => row.id === sibling.id)?.unreadCommentCount).toBe(0);
    expect(viewerRows.items.find((row) => row.id === discussionTicket.id)?.unreadCommentCount).toBe(
      160,
    );
    const myWork = await domain.execute("list_my_work", { view: "list" as const }, member);
    expect(myWork.items.find((row) => row.id === discussionTicket.id)?.unreadCommentCount).toBe(
      160,
    );

    // Bounded window around a distant target and stable previous/next navigation.
    const aroundDistant = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundCommentId: distant.id,
        limit: 50,
      },
      member,
    );
    expect(aroundDistant.targetFound).toBe(true);
    expect(aroundDistant.total).toBe(160);
    expect(aroundDistant.items).toHaveLength(50);
    expect(aroundDistant.offset).toBe(110);
    expect(aroundDistant.hasPrevious).toBe(true);
    expect(aroundDistant.hasNext).toBe(false);
    expect(aroundDistant.items.some((item) => item.id === distant.id)).toBe(true);

    const prevPage = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        beforeCommentId: aroundDistant.items[0]!.id,
        limit: 50,
      },
      member,
    );
    expect(prevPage.offset).toBe(60);
    expect(prevPage.items).toHaveLength(50);
    expect(prevPage.hasPrevious).toBe(true);
    expect(prevPage.hasNext).toBe(true);
    expect(prevPage.items.at(-1)?.id).toBe(posted[109]?.id);

    const nextPage = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        afterCommentId: prevPage.items.at(-1)!.id,
        limit: 50,
      },
      member,
    );
    expect(nextPage.offset).toBe(110);
    expect(nextPage.items.map((item) => item.id)).toEqual(
      aroundDistant.items.map((item) => item.id),
    );

    // Explicit aroundCommentId wins over aroundUnread.
    const explicitWins = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundCommentId: early.id,
        aroundUnread: true,
        limit: 50,
      },
      member,
    );
    expect(explicitWins.targetFound).toBe(true);
    expect(explicitWins.offset).toBe(0);
    expect(explicitWins.items.some((item) => item.id === early.id)).toBe(true);

    // Missing or inaccessible (foreign project) comment falls back cleanly with targetFound: false.
    const foreignAttempt = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundCommentId: foreignComment.id,
        limit: 50,
      },
      member,
    );
    expect(foreignAttempt.targetFound).toBe(false);
    expect(foreignAttempt.offset).toBe(0);
    expect(foreignAttempt.items.some((item) => item.id === foreignComment.id)).toBe(false);

    // Without explicit anchor, aroundUnread opens centered around the latest unread comment.
    const openUnread = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundUnread: true,
        limit: 50,
      },
      viewer,
    );
    expect(openUnread.unreadCount).toBe(160);
    expect(openUnread.unreadCommentId).toBe(latest.id);
    expect(openUnread.items.some((item) => item.id === latest.id)).toBe(true);

    // Viewer (read role) marks read through middle comment: reduces viewer's count only (actor isolation).
    const viewerPartial = await domain.execute(
      "mark_discussion_read",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        throughCommentId: middle.id,
      },
      viewer,
    );
    expect(viewerPartial.unreadCommentCount).toBe(80);
    // Marking an earlier comment never regresses the read position backward.
    const viewerEarlier = await domain.execute(
      "mark_discussion_read",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        throughCommentId: first.id,
      },
      viewer,
    );
    expect(viewerEarlier.unreadCommentCount).toBe(80);
    // Passing a foreign or deleted throughCommentId does not advance the read position to latest.
    const viewerForeign = await domain.execute(
      "mark_discussion_read",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        throughCommentId: foreignComment.id,
      },
      viewer,
    );
    expect(viewerForeign.unreadCommentCount).toBe(80);
    // Member's unread count is untouched by viewer's read position.
    expect(
      (
        await domain.execute(
          "get_ticket",
          { projectId: discussionProject.id, ticketId: discussionTicket.id },
          member,
        )
      ).unreadCommentCount,
    ).toBe(160);

    // Member marks read through latest: advances read position AND reconciles Inbox comment notifications.
    const memberAllRead = await domain.execute(
      "mark_discussion_read",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        throughCommentId: latest.id,
      },
      member,
    );
    expect(memberAllRead.unreadCommentCount).toBe(0);
    const memberCommentInboxAfterRead = (
      await fixture.database.db.execute<{ read_at: Date | string | null }>(sql`
        SELECT n.read_at
        FROM notifications n
        JOIN events e ON e.id = n.event_id
        WHERE n.user_id = ${member.id}
          AND e.ticket_id = ${discussionTicket.id}::uuid
          AND e.type IN ('comment.created', 'comment.updated')
      `)
    ).rows;
    expect(memberCommentInboxAfterRead).toHaveLength(160);
    expect(memberCommentInboxAfterRead.every((row) => row.read_at !== null)).toBe(true);

    // With 0 unread, aroundUnread retains ordinary navigation (offset 0).
    const memberOrdinary = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundUnread: true,
        limit: 50,
      },
      member,
    );
    expect(memberOrdinary.unreadCount).toBe(0);
    expect(memberOrdinary.unreadCommentId).toBeNull();
    expect(memberOrdinary.offset).toBe(0);

    // Marking one notified comment back to unread in Inbox makes it unread again and aroundUnread jumps to it.
    const earlyNotification = (
      await fixture.database.db.execute<{ id: string }>(sql`
        SELECT n.id
        FROM notifications n
        JOIN events e ON e.id = n.event_id
        WHERE n.user_id = ${member.id}
          AND e.ticket_id = ${discussionTicket.id}::uuid
          AND e.type = 'comment.created'
          AND e.data->>'commentId' = ${middle.id}
        LIMIT 1
      `)
    ).rows[0]!;
    await fixture.database.db
      .update(notifications)
      .set({ readAt: null })
      .where(eq(notifications.id, earlyNotification.id));

    const afterInboxUnread = await domain.execute(
      "list_comments",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        aroundUnread: true,
        limit: 50,
      },
      member,
    );
    expect(afterInboxUnread.unreadCount).toBe(1);
    expect(afterInboxUnread.unreadCommentId).toBe(middle.id);
    expect(afterInboxUnread.items.some((item) => item.id === middle.id)).toBe(true);

    // Marking that Inbox notification read again reconciles unreadCount back to 0 without opening the ticket.
    await fixture.database.db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(eq(notifications.id, earlyNotification.id));
    expect(
      (
        await domain.execute(
          "get_ticket",
          { projectId: discussionProject.id, ticketId: discussionTicket.id },
          member,
        )
      ).unreadCommentCount,
    ).toBe(0);

    // Deleting an unread comment removes it from viewer's unread count.
    const latestComment = await domain.execute(
      "add_comment",
      {
        projectId: discussionProject.id,
        ticketId: discussionTicket.id,
        body: "Transient comment",
      },
      owner,
    );
    expect(
      (
        await domain.execute(
          "get_ticket",
          { projectId: discussionProject.id, ticketId: discussionTicket.id },
          viewer,
        )
      ).unreadCommentCount,
    ).toBe(81);
    await domain.execute(
      "delete_comment",
      {
        projectId: discussionProject.id,
        commentId: latestComment.id,
        expectedVersion: latestComment.version,
      },
      owner,
    );
    expect(
      (
        await domain.execute(
          "get_ticket",
          { projectId: discussionProject.id, ticketId: discussionTicket.id },
          viewer,
        )
      ).unreadCommentCount,
    ).toBe(80);
  });

  it("narrows list_my_work by projectId within accessible workspace projects only", async () => {
    const secondWorkspace = await domain.execute(
      "create_workspace",
      { name: "Other Space", slug: "other-space" },
      owner,
    );
    const accessibleA = project;
    const accessibleB = await domain.execute(
      "create_project",
      { workspaceId: project.workspaceId, key: "WORKB", name: "Work B", visibility: "workspace" },
      owner,
    );
    const privateOther = await domain.execute(
      "create_project",
      {
        workspaceId: project.workspaceId,
        key: "PRIVW",
        name: "Private Work",
        visibility: "private",
      },
      owner,
    );
    const archivedProject = await domain.execute(
      "create_project",
      {
        workspaceId: project.workspaceId,
        key: "ARCHW",
        name: "Archived Work",
        visibility: "workspace",
      },
      owner,
    );
    const otherWorkspaceProject = await domain.execute(
      "create_project",
      {
        workspaceId: secondWorkspace.id,
        key: "OTHERW",
        name: "Other Space Work",
        visibility: "workspace",
      },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: accessibleA.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: accessibleB.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: archivedProject.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    await domain.execute(
      "set_member",
      { projectId: otherWorkspaceProject.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const member = writer;

    const aLow = await domain.execute(
      "create_ticket",
      {
        projectId: accessibleA.id,
        title: "Alpha triage low",
        priority: "low",
        assigneeId: member.id,
      },
      owner,
    );
    const aUrgent = await domain.execute(
      "create_ticket",
      {
        projectId: accessibleA.id,
        title: "Alpha triage urgent",
        priority: "urgent",
        assigneeId: member.id,
      },
      owner,
    );
    await domain.execute(
      "create_ticket",
      {
        projectId: accessibleA.id,
        title: "Alpha unrelated",
        priority: "high",
        assigneeId: member.id,
      },
      owner,
    );
    await domain.execute(
      "create_ticket",
      {
        projectId: accessibleB.id,
        title: "Beta triage",
        priority: "urgent",
        assigneeId: member.id,
      },
      owner,
    );
    await domain.execute(
      "create_ticket",
      {
        projectId: archivedProject.id,
        title: "Archived triage",
        priority: "urgent",
        assigneeId: member.id,
      },
      owner,
    );
    await domain.execute(
      "archive_project",
      { projectId: archivedProject.id, expectedVersion: archivedProject.version, archived: true },
      owner,
    );
    await domain.execute(
      "create_ticket",
      { projectId: otherWorkspaceProject.id, title: "Other space triage", assigneeId: member.id },
      owner,
    );
    await domain.execute(
      "create_ticket",
      { projectId: privateOther.id, title: "Secret owner ticket", assigneeId: owner.id },
      owner,
    );

    const filtered = await domain.execute(
      "list_my_work",
      {
        workspaceId: project.workspaceId,
        projectId: accessibleA.id,
        q: "triage",
        sort: "priority",
        order: "asc",
      },
      member,
    );
    expect(filtered.total).toBe(2);
    expect(filtered.items.map((item) => item.id)).toEqual([aUrgent.id, aLow.id]);
    // Equivalent uppercase UUID representations match the same accessible project.
    const upperFiltered = await domain.execute(
      "list_my_work",
      {
        workspaceId: project.workspaceId,
        projectId: accessibleA.id.toUpperCase(),
        q: "triage",
        sort: "priority",
        order: "asc",
      },
      member,
    );
    expect(upperFiltered.total).toBe(2);
    expect(upperFiltered.items.map((item) => item.id)).toEqual([aUrgent.id, aLow.id]);

    // Inaccessible private project, cross-workspace project, archived project, and unknown UUID
    // all return empty results without leaking existence.
    for (const blockedProjectId of [
      privateOther.id,
      otherWorkspaceProject.id,
      archivedProject.id,
      "99999999-9999-4999-8999-999999999999",
    ]) {
      const empty = await domain.execute(
        "list_my_work",
        { workspaceId: project.workspaceId, projectId: blockedProjectId },
        member,
      );
      expect(empty.total).toBe(0);
      expect(empty.items).toEqual([]);
    }
  });

  it("updates saved views in place with version checks, pinned ordering, one personal default, and user isolation", async () => {
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "reader" },
      owner,
    );
    const member = writer;

    const alpha = await domain.execute(
      "save_view",
      { projectId: project.id, name: "Alpha queue", filters: { kind: ["bug"] } },
      owner,
    );
    const zeta = await domain.execute(
      "save_view",
      {
        projectId: project.id,
        name: "Zeta critical",
        filters: { kind: ["bug"], difficulty: ["high"] },
        pinned: true,
        isDefault: true,
      },
      owner,
    );
    expect(alpha).toMatchObject({ pinned: false, isDefault: false, version: 1 });
    expect(zeta).toMatchObject({ pinned: true, isDefault: true, version: 1 });

    // Pinned views order before unpinned views, then alphabetically.
    const listed = await domain.execute("list_views", { projectId: project.id }, owner);
    expect(listed.map((view) => view.id)).toEqual([zeta.id, alpha.id]);

    // Update in place keeps the same ID and bumps version; stale expectedVersion fails.
    const updated = await domain.execute(
      "update_view",
      {
        projectId: project.id,
        viewId: alpha.id,
        expectedVersion: alpha.version,
        name: "Alpha triage",
        filters: { kindNot: ["chore"], difficulty: ["med", "high"] },
        pinned: true,
        isDefault: true,
      },
      owner,
    );
    expect(updated).toMatchObject({
      id: alpha.id,
      name: "Alpha triage",
      pinned: true,
      isDefault: true,
      version: 2,
    });
    expect(updated.filters).toMatchObject({ kindNot: ["chore"], difficulty: ["med", "high"] });

    // Promoting alpha to default cleared zeta's default and bumped zeta's version.
    const afterPromote = await domain.execute("list_views", { projectId: project.id }, owner);
    expect(
      afterPromote.map((view) => [view.id, view.pinned, view.isDefault, view.version]),
    ).toEqual([
      [alpha.id, true, true, 2],
      [zeta.id, true, false, 2],
    ]);

    // Stale edit and stale delete both reject with version_conflict.
    await expect(
      domain.execute(
        "update_view",
        { projectId: project.id, viewId: zeta.id, expectedVersion: 1, pinned: false },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    await expect(
      domain.execute(
        "delete_view",
        { projectId: project.id, viewId: alpha.id, expectedVersion: 1 },
        owner,
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });

    // Another user cannot see, edit, or delete owner's views, and keeps independent personal defaults.
    expect(await domain.execute("list_views", { projectId: project.id }, member)).toEqual([]);
    await expect(
      domain.execute(
        "update_view",
        { projectId: project.id, viewId: alpha.id, expectedVersion: 2, name: "Hijack" },
        member,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      domain.execute("delete_view", { projectId: project.id, viewId: alpha.id }, member),
    ).rejects.toMatchObject({ code: "not_found" });

    const memberDefault = await domain.execute(
      "save_view",
      {
        projectId: project.id,
        name: "Member default",
        filters: { status: ["todo"] },
        isDefault: true,
      },
      member,
    );
    expect(memberDefault.isDefault).toBe(true);
    // Owner's default is unaffected by member's default.
    expect(
      (await domain.execute("list_views", { projectId: project.id }, owner)).find(
        (view) => view.isDefault,
      )?.id,
    ).toBe(alpha.id);

    // Deleting owner's default view leaves no default for owner while preserving member's default.
    await domain.execute(
      "delete_view",
      { projectId: project.id, viewId: alpha.id, expectedVersion: 2 },
      owner,
    );
    const ownerRemaining = await domain.execute("list_views", { projectId: project.id }, owner);
    expect(ownerRemaining.map((view) => view.id)).toEqual([zeta.id]);
    expect(ownerRemaining.some((view) => view.isDefault)).toBe(false);
    expect(
      (await domain.execute("list_views", { projectId: project.id }, member)).find(
        (view) => view.isDefault,
      )?.id,
    ).toBe(memberDefault.id);
  });

  it("creates up to 50 tickets atomically with mutual ref substitution, blockers, uploads, events, and requestId retries", async () => {
    const siblingProject = await domain.execute(
      "create_project",
      { key: `XB${crypto.randomUUID().slice(0, 6).toUpperCase()}`, name: "Cross blockers" },
      owner,
    );
    const localBlocker = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Existing local blocker" },
      owner,
    );
    const crossBlocker = await domain.execute(
      "create_ticket",
      { projectId: siblingProject.id, title: "Existing cross-project blocker" },
      owner,
    );
    const staged = await domain.execute(
      "stage_upload",
      {
        projectId: project.id,
        name: "spec.txt",
        contentType: "text/plain",
        data: Buffer.from("batch attachment").toString("base64"),
      },
      owner,
    );

    const beforeClock = (await domain.readEventClock()).value;
    const requestId = crypto.randomUUID();
    const batchInput = {
      projectId: project.id,
      requestId,
      tickets: [
        {
          ref: "follow",
          title: "Follow-up",
          description:
            "Follows {{ref:base}} and mentions itself {{ref:follow}}; keeps {{mustache}}.",
          acceptanceCriteria: "Blocked by {{ref:base}}.",
          holdReason: "Waiting on {{ref:base}}",
          labels: ["batch-a"],
          uploads: [staged.id],
          blockedBy: ["ref:base", "ref:base", localBlocker.key, localBlocker.id, crossBlocker.id],
        },
        {
          ref: "base",
          title: "Base work",
          description: "Unblocks {{ref:follow}}.",
          acceptanceCriteria: "Unblocks {{ref:follow}} cleanly.",
          labels: ["batch-b"],
        },
      ],
    };
    const created = await domain.execute("create_tickets", batchInput, owner);
    expect(created).toEqual([
      { ref: "follow", id: expect.any(String), key: `${project.key}-2`, version: 1 },
      { ref: "base", id: expect.any(String), key: `${project.key}-3`, version: 1 },
    ]);
    const [followRef, baseRef] = created;

    const follow = await domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: followRef!.id },
      owner,
    );
    const base = await domain.execute(
      "get_ticket",
      { projectId: project.id, ticketId: baseRef!.id },
      owner,
    );
    expect(follow.ticket).toMatchObject({
      description: `Follows ${baseRef!.key} and mentions itself ${followRef!.key}; keeps {{mustache}}.`,
      acceptanceCriteria: `Blocked by ${baseRef!.key}.`,
      holdReason: `Waiting on ${baseRef!.key}`,
    });
    expect(base.ticket).toMatchObject({
      description: `Unblocks ${followRef!.key}.`,
      acceptanceCriteria: `Unblocks ${followRef!.key} cleanly.`,
    });

    const rels = await domain.execute(
      "list_relations",
      { projectId: project.id, ticketId: followRef!.id },
      owner,
    );
    expect(rels.map((rel) => rel.sourceId).toSorted()).toEqual(
      [baseRef!.id, localBlocker.id, crossBlocker.id].toSorted(),
    );
    expect(rels.every((rel) => rel.type === "blocks" && rel.targetId === followRef!.id)).toBe(true);

    const attached = await domain.execute(
      "list_attachments",
      { projectId: project.id, ticketId: followRef!.id },
      owner,
    );
    expect(attached.map((item) => item.id)).toEqual([staged.id]);

    // Events commit in one batch, including cross-project relation.added.
    const batchEvents = await domain.readEvents(owner, beforeClock);
    expect(batchEvents.items.filter((event) => event.type === "ticket.created")).toHaveLength(2);
    expect(
      batchEvents.items.filter(
        (event) => event.type === "relation.added" && event.projectId === siblingProject.id,
      ),
    ).toHaveLength(1);
    expect(batchEvents.items.filter((event) => event.type === "attachment.created")).toHaveLength(
      1,
    );

    // Retrying with the same requestId replays the exact result without creating duplicates.
    const retried = await domain.execute("create_tickets", batchInput, owner);
    expect(retried).toEqual(created);
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(3);
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          requestId,
          tickets: [{ ref: "different", title: "Changed payload" }],
        },
        owner,
      ),
    ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });

    // Maximum batch size of 50 tickets succeeds atomically in input order.
    const fifty = await domain.execute(
      "create_tickets",
      {
        projectId: project.id,
        tickets: Array.from({ length: 50 }, (_, index) => ({
          ref: `n${index}`,
          title: `Batch ${index}`,
          description: index === 0 ? "Chain ends at {{ref:n49}}" : "After {{ref:n0}}",
          blockedBy: index > 0 ? [`ref:n${index - 1}`] : [],
        })),
      },
      owner,
    );
    expect(fifty).toHaveLength(50);
    expect(fifty[0]!.ref).toBe("n0");
    expect(fifty[49]!.ref).toBe("n49");
    expect(
      (await domain.execute("get_ticket", { projectId: project.id, ticketId: fifty[0]!.id }, owner))
        .ticket.description,
    ).toBe(`Chain ends at ${fifty[49]!.key}`);
  });

  it("rejects batch cycles, unreadable blockers, validation errors, overflow, and intake credentials atomically", async () => {
    await domain.execute(
      "set_member",
      { projectId: project.id, email: "writer@example.test", role: "writer" },
      owner,
    );
    const secretProject = await domain.execute(
      "create_project",
      {
        key: `SEC${crypto.randomUUID().slice(0, 5).toUpperCase()}`,
        name: "Private blockers",
        visibility: "private",
      },
      owner,
    );
    const secretTicket = await domain.execute(
      "create_ticket",
      { projectId: secretProject.id, title: "Hidden from member" },
      owner,
    );
    // Existing parent/blocker chain in project for mixed DB cycle test: parent blocks root.
    const root = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Root" },
      owner,
    );
    const parent = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Parent" },
      owner,
    );
    await domain.execute(
      "add_relation",
      { projectId: project.id, ticketId: parent.id, targetId: root.id, type: "blocks" },
      owner,
    );

    const beforeTotal = (await domain.execute("list_tickets", { projectId: project.id }, owner))
      .total;
    const beforeClock = (await domain.readEventClock()).value;

    // Self-block cycle.
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          tickets: [{ ref: "solo", title: "Self loop", blockedBy: ["ref:solo"] }],
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "dependency_cycle",
      message: expect.stringContaining("solo"),
    });

    // Multi-node batch cycle (a -> b -> c -> a).
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          tickets: [
            { ref: "a", title: "A", blockedBy: ["ref:c"] },
            { ref: "b", title: "B", blockedBy: ["ref:a"] },
            { ref: "c", title: "C", blockedBy: ["ref:b"] },
          ],
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "dependency_cycle",
      details: expect.objectContaining({ cycle: expect.any(Array) }),
    });

    // Mixed batch + database cycle: root -> step1 -> step2 -> parent -> root.
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          tickets: [
            { ref: "step1", title: "Step 1", blockedBy: [root.id] },
            { ref: "step2", title: "Step 2", parentId: parent.id, blockedBy: ["ref:step1"] },
          ],
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "dependency_cycle",
      details: expect.objectContaining({ ref: expect.stringMatching(/^step[12]$/) }),
    });

    // Unreadable blocker (private project) and unknown blocker both fail 404 naming the item.
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          tickets: [
            { ref: "okItem", title: "Valid first" },
            { ref: "badBlocker", title: "Hidden dep", blockedBy: [secretTicket.id] },
          ],
        },
        writer,
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      message: expect.stringContaining("badBlocker"),
      details: { ref: "badBlocker", index: 1, blocker: secretTicket.id },
    });

    // Post-substitution length overflow on holdReason rejects atomically and names the item.
    await expect(
      domain.execute(
        "create_tickets",
        {
          projectId: project.id,
          tickets: [
            { ref: "x", title: "Target" },
            {
              ref: "overflow",
              title: "Too long after substitution",
              holdReason: `${"h".repeat(1991)}{{ref:x}}`,
            },
          ],
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "validation_error",
      message: expect.stringContaining("overflow"),
    });

    // Intake-only credentials cannot run create_tickets.
    const intakeActor = { ...owner, machine: true, scopes: ["intake" as const] };
    await expect(
      domain.execute(
        "create_tickets",
        { projectId: project.id, tickets: [{ ref: "i1", title: "Intake batch" }] },
        intakeActor,
      ),
    ).rejects.toMatchObject({ status: 403, code: "insufficient_scope" });

    // Nothing was created, no events published, and nextNumber did not advance.
    expect((await domain.execute("list_tickets", { projectId: project.id }, owner)).total).toBe(
      beforeTotal,
    );
    expect((await domain.readEventClock()).value).toBe(beforeClock);
    const next = await domain.execute(
      "create_ticket",
      { projectId: project.id, title: "Next sequential key" },
      owner,
    );
    expect(next.key).toBe(`${project.key}-3`);
  });
});

import { expect, it, vi } from "vite-plus/test";
import {
  createLinkController,
  createProjectContexts,
  createSearchBarHandle,
  discussionWindowQueryInput,
  initialDiscussionWindow,
  isAuthCallbackUrl,
  linkTarget,
  parseAppLink,
  relocationTarget,
  resolveTicketLink,
  settingsRouteId,
  shouldRetryTicketQuery,
  type LinkSource,
  type TicketResolutionClient,
} from "./navigation.ts";
import { ApiError, ticketFilter, type Output, type Ticket } from "@kanvil/contracts";

it("isolates settings pages by section and entity, including implicit General routes", () => {
  const destinations = [
    { section: "appearance" },
    { section: "preferences" },
    { workspaceId: "one", section: "general" },
    { workspaceId: "one", section: "members" },
    { workspaceId: "two", section: "general" },
    { projectId: "three", section: "general" },
    { projectId: "three", section: "members" },
    { projectId: "four", section: "general" },
    { section: "general" },
    { section: "users" },
  ];
  expect(new Set(destinations.map((params) => settingsRouteId({ params }))).size).toBe(
    destinations.length,
  );
  expect(settingsRouteId({ params: { projectId: "three" } })).toBe(
    settingsRouteId({ params: { projectId: "three", section: "general" } }),
  );
  expect(settingsRouteId({ params: {} })).toBe(settingsRouteId({ params: { section: "general" } }));
});

it("restores each project's browsing context without borrowing another project's selection", () => {
  const contexts = createProjectContexts();
  const filters = ticketFilter.parse({ status: "todo", priority: "high" });
  contexts.save("project-a", {
    filters,
    query: "release",
    selectedTicketId: "ticket-a",
    secondaryVisible: false,
    sidebarHidden: true,
    location: { projectId: "project-a", layout: "board", viewId: "view-a", collection: "planning" },
    anchor: new Date("2026-10-26T12:00:00Z"),
    scrollOffset: 480,
  });
  contexts.save("project-b", { query: "deployment", scrollOffset: 50 });
  contexts.save("project-a", { scrollOffset: 640 });
  expect(contexts.get("project-a")).toEqual({
    filters,
    query: "release",
    selectedTicketId: "ticket-a",
    secondaryVisible: false,
    sidebarHidden: true,
    location: { projectId: "project-a", layout: "board", viewId: "view-a", collection: "planning" },
    anchor: new Date("2026-10-26T12:00:00Z"),
    scrollOffset: 640,
  });
  expect(contexts.get("project-b")).toEqual({ query: "deployment", scrollOffset: 50 });
});

it("isolates accounts and refuses writes from mounted screens after sign-out", () => {
  const first = createProjectContexts(),
    second = createProjectContexts();
  first.save("project", { query: "private", selectedTicketId: "private-ticket" });
  expect(second.get("project")).toBeUndefined();
  first.clear();
  first.save("project", { query: "late scroll callback" });
  expect(first.get("project")).toBeUndefined();
  second.save("project", { query: "other account" });
  expect(second.get("project")?.query).toBe("other account");
});

it("restores late-mounted search controls without overwriting typing when their handle refreshes", async () => {
  const handle = createSearchBarHandle("cached query"),
    writes: string[] = [];
  const commands = {
    focus() {},
    blur() {},
    clearText() {},
    cancelSearch() {},
    toggleCancelButton() {},
    setText(value: string) {
      writes.push(value);
    },
  };
  handle.ref.current = commands;
  expect(writes).toEqual(["cached query"]);
  handle.updateText("edited query");
  expect(writes).toEqual(["cached query"]);
  handle.ref.current = null;
  handle.ref.current = commands;
  expect(writes).toEqual(["cached query"]);
  await Promise.resolve();
  handle.ref.current = null;
  await Promise.resolve();
  handle.ref.current = commands;
  expect(handle.ref.current).toBe(commands);
  expect(writes).toEqual(["cached query", "edited query"]);
});

it("retains collection disclosure choices and workspace searches only within their account", () => {
  const contexts = createProjectContexts();
  contexts.save("a", { collapsedSections: { all: ["ready"], planning: ["archived"] } });
  contexts.save("a", { query: "search" });
  expect(contexts.get("a")?.collapsedSections).toEqual({ all: ["ready"], planning: ["archived"] });
  expect(contexts.get("b")?.collapsedSections).toBeUndefined();
  contexts.saveSearch("workspace-a", "work", "release");
  contexts.saveSearch("workspace-a", "search", "comment");
  expect(contexts.search("workspace-a", "work")).toBe("release");
  expect(contexts.search("workspace-a", "search")).toBe("comment");
  expect(contexts.search("workspace-b", "work")).toBe("");
  contexts.clear();
  contexts.saveSearch("workspace-a", "work", "late");
  expect(contexts.search("workspace-a", "work")).toBe("");
});

it("recent project order does not discard browsing state or revive a signed-out account", () => {
  const contexts = createProjectContexts();
  contexts.save("one", { query: "important" });
  contexts.touch("one");
  contexts.touch("two");
  contexts.touch("one");
  expect(contexts.recent()).toEqual(["one", "two"]);
  expect(contexts.get("one")?.query).toBe("important");
  contexts.clear();
  contexts.touch("one");
  expect(contexts.recent()).toEqual([]);
});

it("focuses a requested native search after its control mounts, after restoring its query", () => {
  const handle = createSearchBarHandle("retained"),
    calls: string[] = [];
  handle.focus();
  expect(calls).toEqual([]);
  handle.ref.current = {
    focus() {
      calls.push("focus");
    },
    blur() {},
    clearText() {},
    cancelSearch() {},
    toggleCancelButton() {},
    setText(value: string) {
      calls.push(value);
    },
  };
  expect(calls).toEqual(["retained", "focus"]);
});

it("reads instance pages, kanvil:// paths, bare keys and previews as the same destinations", () => {
  const ticket = { tab: "Projects", projectId: "KAN", ticketId: "KAN-12" };
  for (const url of [
    "https://kanvil.example.com/projects/KAN/tickets/KAN-12",
    "kanvil://projects/KAN/tickets/KAN-12",
    "kanvil://kanvil.example.com/projects/KAN/tickets/KAN-12",
    "kanvil://KAN-12",
    "kanvil://tickets/KAN-12",
    "https://kanvil.example.com/inbox?peek=KAN-12",
    "https://kanvil.example.com/projects/OPS?peek=KAN-12&peekProject=KAN",
  ])
    expect(linkTarget(url), url).toEqual(ticket);
  expect(linkTarget("https://kanvil.example.com/projects/OPS?peek=5f1c")).toEqual({
    tab: "Projects",
    projectId: "OPS",
    ticketId: "5f1c",
  });
  expect(linkTarget("http://localhost:5180/projects/KAN/planning")).toEqual({
    tab: "Projects",
    projectId: "KAN",
    collection: "planning",
  });
  expect(linkTarget("kanvil://my-work")).toEqual({ tab: "Work" });
  expect(linkTarget("https://kanvil.example.com/")).toEqual({ tab: "Projects" });
  for (const url of [
    "kanvil://auth/callback?code=1",
    "https://kanvil.example.com/api/v1/info",
    "https://kanvil.example.com/invite/token",
    "https://kanvil.example.com/inbox?peek=5f1c",
    "exp+kanvil://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081",
  ])
    expect(linkTarget(url), url).toBeNull();
});

it("preserves comment anchors across ticket and preview links while keeping auth callbacks separate", () => {
  expect(
    linkTarget("https://kanvil.example.com/projects/OPS?peek=KAN-12&peekProject=KAN#comment-4"),
  ).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-12",
    commentId: "4",
  });
  expect(linkTarget("https://kanvil.example.com/projects/KAN/tickets/KAN-12#comment-c-99")).toEqual(
    {
      tab: "Projects",
      projectId: "KAN",
      ticketId: "KAN-12",
      commentId: "c-99",
    },
  );
  expect(linkTarget("kanvil://KAN-12#comment-c-99")).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-12",
    commentId: "c-99",
  });
  expect(linkTarget("https://kanvil.example.com/inbox?peek=KAN-12#comment-c-99")).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-12",
    commentId: "c-99",
  });
  expect(linkTarget("kanvil://auth/callback?code=1&peek=KAN-12#comment-4")).toBeNull();
});

function createFakeLinkSource(initialUrl: string | null = null) {
  let resolveInitial: ((url: string | null) => void) | undefined;
  let initialCalls = 0;
  const listeners = new Set<(url: string) => void>();
  const source: LinkSource = {
    getInitialURL() {
      initialCalls += 1;
      return initialUrl === "__deferred__"
        ? new Promise<string | null>((resolve) => {
            resolveInitial = resolve;
          })
        : Promise.resolve(initialUrl);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    emit(url: string) {
      for (const listener of listeners) listener(url);
    },
    resolveInitial(url: string | null) {
      resolveInitial?.(url);
    },
    initialCalls: () => initialCalls,
  };
}

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "10000000-0000-4000-8000-000000000012",
    projectId: "10000000-0000-4000-8000-000000000001",
    key: "KAN-12",
    number: 12,
    title: "Linked ticket",
    description: "",
    acceptanceCriteria: "",
    status: "todo",
    stateId: "10000000-0000-4000-8000-000000000010",
    priority: "medium",
    kind: "bug",
    difficulty: "med",
    labels: [],
    scopes: [],
    assigneeId: null,
    parentId: null,
    epicIds: [],
    epicId: null,
    automationReady: false,
    holdReason: null,
    startAt: null,
    dueAt: null,
    archived: false,
    claimRequired: false,
    customFields: {},
    version: 1,
    createdBy: "user-1",
    createdByAgent: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeTicketResponse(ticket: Ticket): Output<"get_ticket"> {
  return {
    ticket,
    readiness: { ready: true, reasons: [] },
    claim: null,
    subscribed: false,
    canReleaseClaim: false,
  };
}

it("retains a cold or warm link through sign-in and failed login for its intended instance and consumes it once", async () => {
  const coldUrl = "https://a.kanvil.test/projects/KAN/tickets/KAN-12#comment-c-7";
  const fake = createFakeLinkSource(coldUrl);
  let clock = 1000;
  const controller = createLinkController(fake.source, { now: () => clock });
  const stop = controller.start();
  await Promise.resolve();
  controller.setInstance("https://a.kanvil.test");
  controller.setSignedIn(false);

  // Repeated delivery of the same pending link does not replace or duplicate it.
  const firstPending = controller.peek("https://a.kanvil.test");
  expect(firstPending?.link.target).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-12",
    commentId: "c-7",
  });
  expect(fake.initialCalls()).toBe(1);
  expect(controller.receive(coldUrl)).toBe(false);
  expect(controller.peek("https://a.kanvil.test")?.id).toBe(firstPending?.id);

  // Auth callbacks and foreign-instance URLs stay separate and never overwrite the pending link.
  expect(isAuthCallbackUrl("kanvil://auth/callback?code=abc")).toBe(true);
  expect(isAuthCallbackUrl("https://a.kanvil.test/api/auth/callback/oidc?code=abc")).toBe(true);
  fake.emit("kanvil://auth/callback?code=abc&peek=OPS-1");
  fake.emit("https://b.kanvil.test/projects/OPS/tickets/OPS-9");
  expect(controller.peek("https://a.kanvil.test")?.id).toBe(firstPending?.id);
  expect(controller.peek("https://b.kanvil.test")).toBeNull();

  // Login failure keeps the user signed out and retains the pending destination for retry.
  controller.setSignedIn(false);
  expect(controller.peek("https://a.kanvil.test")?.id).toBe(firstPending?.id);

  // Sign-in consumes the destination once.
  controller.setSignedIn(true);
  const consumed = controller.consume("https://a.kanvil.test");
  expect(consumed?.link.url).toBe(coldUrl);
  expect(controller.consume("https://a.kanvil.test")).toBeNull();

  // An immediate startup echo of the cold URL is deduped, while a later warm tap reopens it.
  fake.emit(coldUrl);
  expect(controller.peek("https://a.kanvil.test")).toBeNull();
  clock += 5000;
  fake.emit(coldUrl);
  expect(controller.consume("https://a.kanvil.test")?.link.url).toBe(coldUrl);

  // Signing out and back in never replays the consumed cold link.
  controller.setSignedIn(false);
  controller.setSignedIn(true);
  expect(controller.consume("https://a.kanvil.test")).toBeNull();
  stop();
});

it("supersedes pending links with newer links and clears on cancellation, sign-out or instance switch", async () => {
  const fake = createFakeLinkSource("__deferred__");
  const controller = createLinkController(fake.source);
  const stop = controller.start();
  controller.setInstance("https://a.kanvil.test");

  // A warm link arriving before getInitialURL resolves wins over the stale cold URL.
  fake.emit("kanvil://KAN-1#comment-c-1");
  fake.resolveInitial("https://a.kanvil.test/projects/KAN/tickets/KAN-0");
  await Promise.resolve();
  expect(controller.peek("https://a.kanvil.test")?.link.target).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-1",
    commentId: "c-1",
  });

  // Newer warm link supersedes the pending link.
  fake.emit("https://a.kanvil.test/projects/OPS?peek=KAN-2&peekProject=KAN#comment-c-2");
  expect(controller.peek("https://a.kanvil.test")?.link.target).toEqual({
    tab: "Projects",
    projectId: "KAN",
    ticketId: "KAN-2",
    commentId: "c-2",
  });

  // Cancellation clears the pending link.
  controller.clear("cancel");
  expect(controller.peek("https://a.kanvil.test")).toBeNull();

  // Scheme-relative kanvil:// links bind to the current instance and clear on instance switch.
  fake.emit("kanvil://KAN-3");
  expect(controller.peek("https://a.kanvil.test")?.intendedOrigin).toBe("https://a.kanvil.test");
  controller.setInstance("https://b.kanvil.test");
  expect(controller.peek("https://b.kanvil.test")).toBeNull();
  expect(controller.consume("https://b.kanvil.test")).toBeNull();

  // Sign-out clears any pending link queued while signed in.
  controller.setSignedIn(true);
  fake.emit("kanvil://b.kanvil.test/projects/OPS/tickets/OPS-5#comment-c-5");
  expect(parseAppLink("kanvil://b.kanvil.test/projects/OPS/tickets/OPS-5#comment-c-5")?.host).toBe(
    "b.kanvil.test",
  );
  expect(controller.peek("https://b.kanvil.test")?.link.target).toEqual({
    tab: "Projects",
    projectId: "OPS",
    ticketId: "OPS-5",
    commentId: "c-5",
  });
  controller.setSignedIn(false);
  expect(controller.peek("https://b.kanvil.test")).toBeNull();
  stop();
});

it("follows relocated keys and IDs through resolve_ticket, targets the direct comment window and stops safely on missing or looping targets", async () => {
  const oldProjectId = "10000000-0000-4000-8000-000000000001";
  const newProjectId = "10000000-0000-4000-8000-000000000002";
  const movedTicket = makeTicket({
    id: "10000000-0000-4000-8000-000000000099",
    projectId: newProjectId,
    key: "NEW-5",
    number: 5,
  });
  const projects = [
    { id: oldProjectId, key: "OLD" },
    { id: newProjectId, key: "NEW" },
  ];

  // 4xx ticket reads do not retry; transient/network failures allow retry.
  expect(shouldRetryTicketQuery(0, new ApiError(404, "not_found", "Missing"))).toBe(false);
  expect(shouldRetryTicketQuery(0, new ApiError(403, "forbidden", "Denied"))).toBe(false);
  expect(shouldRetryTicketQuery(0, new TypeError("Network request failed"))).toBe(true);
  expect(shouldRetryTicketQuery(1, new TypeError("Network request failed"))).toBe(false);

  // Relocated by former key: get_ticket 404 -> resolve_ticket -> current project, ticket & comment window.
  const movedClient: TicketResolutionClient = {
    getTicket: vi.fn(async () => {
      throw new ApiError(404, "not_found", "Ticket not found");
    }),
    resolveTicket: vi.fn(async () => ({
      ticket: movedTicket,
      project: { id: newProjectId, key: "NEW", name: "New Project" },
    })),
  };
  const byOldKey = await resolveTicketLink(
    movedClient,
    { projectId: "OLD", ticketId: "OLD-12", commentId: "comment-42" },
    projects,
  );
  expect(byOldKey).toEqual({
    status: "found",
    projectId: newProjectId,
    projectName: "New Project",
    ticketId: movedTicket.id,
    commentId: "comment-42",
    relocated: true,
    ticket: movedTicket,
  });
  expect(
    discussionWindowQueryInput(
      byOldKey.projectId,
      byOldKey.ticketId,
      initialDiscussionWindow(byOldKey.commentId),
    ),
  ).toEqual({
    projectId: newProjectId,
    ticketId: movedTicket.id,
    aroundCommentId: "comment-42",
  });

  // Relocated by UUID when the original project is no longer in the user's project list.
  const byUuid = await resolveTicketLink(
    movedClient,
    { projectId: "missing-project", ticketId: movedTicket.id, commentId: "comment-77" },
    [{ id: newProjectId, key: "NEW" }],
  );
  expect(byUuid).toMatchObject({
    status: "found",
    projectId: newProjectId,
    ticketId: movedTicket.id,
    commentId: "comment-77",
    relocated: true,
  });

  // Deleted or inaccessible ticket terminates safely as unavailable without looping.
  const deniedClient: TicketResolutionClient = {
    getTicket: vi.fn(async () => {
      throw new ApiError(403, "forbidden", "Denied");
    }),
    resolveTicket: vi.fn(async () => {
      throw new ApiError(404, "not_found", "Not found");
    }),
  };
  expect(
    await resolveTicketLink(deniedClient, { projectId: "OLD", ticketId: "OLD-999" }, projects),
  ).toEqual({
    status: "unavailable",
    projectId: oldProjectId,
    ticketId: "OLD-999",
  });

  // Redirect-loop guard: same canonical target or alreadyRelocated terminates as unavailable.
  const loopingClient: TicketResolutionClient = {
    getTicket: vi.fn(async () => {
      throw new ApiError(404, "not_found", "Not found");
    }),
    resolveTicket: vi.fn(async () => ({
      ticket: makeTicket({ id: movedTicket.id, projectId: oldProjectId }),
      project: { id: oldProjectId, key: "OLD", name: "Old" },
    })),
  };
  expect(
    await resolveTicketLink(
      loopingClient,
      { projectId: "OLD", ticketId: movedTicket.id },
      projects,
    ),
  ).toEqual({
    status: "unavailable",
    projectId: oldProjectId,
    ticketId: movedTicket.id,
  });
  expect(
    relocationTarget(
      newProjectId,
      movedTicket.id,
      { ticket: movedTicket, project: { id: newProjectId, key: "NEW", name: "New" } },
      false,
    ),
  ).toBeNull();
  expect(
    relocationTarget(
      oldProjectId,
      "OLD-12",
      { ticket: movedTicket, project: { id: newProjectId, key: "NEW", name: "New" } },
      true,
    ),
  ).toBeNull();

  // Offline failure stays retryable with the comment anchor preserved, then succeeds once online.
  let offline = true;
  const flakyClient: TicketResolutionClient = {
    getTicket: vi.fn(async () => {
      if (offline) throw new TypeError("Network request failed");
      return makeTicketResponse(movedTicket);
    }),
    resolveTicket: vi.fn(async () => {
      throw new ApiError(404, "not_found", "Unused");
    }),
  };
  const firstTry = await resolveTicketLink(
    flakyClient,
    { projectId: "NEW", ticketId: "NEW-5", commentId: "comment-88" },
    projects,
  );
  expect(firstTry).toMatchObject({
    status: "retryable",
    projectId: newProjectId,
    ticketId: "NEW-5",
    commentId: "comment-88",
  });
  offline = false;
  const retry = await resolveTicketLink(
    flakyClient,
    {
      projectId: firstTry.projectId,
      ticketId: firstTry.ticketId,
      ...(firstTry.commentId ? { commentId: firstTry.commentId } : {}),
    },
    projects,
  );
  expect(retry).toEqual({
    status: "found",
    projectId: newProjectId,
    ticketId: movedTicket.id,
    commentId: "comment-88",
    relocated: false,
    ticket: movedTicket,
  });
});

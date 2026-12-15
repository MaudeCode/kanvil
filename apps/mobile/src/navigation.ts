import type {
  NativeStackNavigationProp,
  NativeStackScreenProps,
} from "@react-navigation/native-stack";
import type { NavigatorScreenParams } from "@react-navigation/native";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { projectSections, type TicketLayout } from "@kanvil/contracts/navigation";
import type { SearchBarCommands, SearchBarProps } from "react-native-screens";
import { ApiError, type Input, type Output, type Ticket } from "@kanvil/contracts";
export type Routes = {
  Home: undefined;
  Tickets: {
    projectId: string;
    name?: string;
    layout?: TicketLayout;
    collection?: "all" | "planning";
    viewId?: string;
    selectedTicketId?: string;
    commentId?: string;
    relocated?: boolean;
    selectionToken?: number;
  };
  Ticket: { projectId: string; ticketId: string; commentId?: string; relocated?: boolean };
  Edit: { projectId: string; ticketId?: string };
  WorkspaceSettings: { workspaceId: string; section?: string };
  ProjectSettings: { projectId: string; section?: string };
  AccountSettings: { section: string };
  Administration: { section?: string };
  CreateWorkspace: undefined;
  Import: { workspaceId: string };
};
export type TabRoutes = {
  Projects: NavigatorScreenParams<Routes>;
  Work: NavigatorScreenParams<Routes>;
  Inbox: NavigatorScreenParams<Routes>;
  Search: NavigatorScreenParams<Routes>;
  Settings: NavigatorScreenParams<Routes>;
};
// Every link the app accepts reads the same way: an instance page (https), the same path after
// kanvil://, a bare ticket key, and the web preview parameter. Sign-in callbacks are not pages.
export type LinkTarget =
  | {
      tab: "Projects";
      projectId?: string;
      ticketId?: string;
      commentId?: string;
      collection?: "planning";
    }
  | { tab: "Work" | "Inbox" | "Search" | "Settings" };
export type ParsedAppLink = {
  url: string;
  target: LinkTarget;
  origin?: string;
  host?: string;
};
const ticketKey = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const commentAnchor = /^comment-(.+)$/;
const linkTabs: Partial<Record<string, "Work" | "Inbox" | "Search" | "Settings">> = {
  inbox: "Inbox",
  "my-work": "Work",
  search: "Search",
  settings: "Settings",
};
function decoded(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
export function normalizeOrigin(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}
export function isAuthCallbackUrl(url: string): boolean {
  const trimmed = url.trim();
  const match = /^(kanvil|https?):\/\/([^?#]*)/i.exec(trimmed);
  if (!match) return false;
  const scheme = match[1]?.toLowerCase();
  const segments = (match[2] ?? "").split("/").filter(Boolean).map(decoded);
  if (scheme === "kanvil") {
    if (segments[0]?.toLowerCase() === "auth") return true;
    if (segments[0]?.includes(".") || segments[0]?.includes(":")) segments.shift();
    return (
      segments[0]?.toLowerCase() === "auth" ||
      (segments[0]?.toLowerCase() === "api" && segments[1]?.toLowerCase() === "auth")
    );
  }
  segments.shift();
  return segments[0]?.toLowerCase() === "api" && segments[1]?.toLowerCase() === "auth";
}
export function parseAppLink(url: string): ParsedAppLink | null {
  const trimmed = url.trim();
  if (!trimmed || isAuthCallbackUrl(trimmed)) return null;
  const match = /^(kanvil|https?):\/\/([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(trimmed);
  if (!match) return null;
  const scheme = match[1]?.toLowerCase();
  const segments = (match[2] ?? "").split("/").filter(Boolean).map(decoded);
  let origin: string | undefined;
  let host: string | undefined;
  // A web address, and kanvil://host/..., name the instance before the page.
  if (scheme !== "kanvil") {
    const normalized = normalizeOrigin(trimmed);
    if (!normalized) return null;
    origin = normalized;
    segments.shift();
  } else if (segments[0]?.includes(".") || segments[0]?.includes(":")) {
    host = segments.shift()?.toLowerCase();
  }
  const query = new Map(
    (match[3] ?? "")
      .split("&")
      .filter(Boolean)
      .map((pair) => {
        const separator = pair.indexOf("=");
        const name = separator < 0 ? pair : pair.slice(0, separator);
        const value = separator < 0 ? "" : pair.slice(separator + 1);
        return [decoded(name), decoded(value)] as const;
      }),
  );
  const fragment = decoded(match[4] ?? "");
  const commentId = commentAnchor.exec(fragment)?.[1]?.trim() || undefined;
  const [first, second, third, fourth] = segments;
  if (first === "api" || first === "invite" || first === "auth") return null;
  const wrap = (target: LinkTarget | null): ParsedAppLink | null =>
    target
      ? {
          url: trimmed,
          target,
          ...(origin ? { origin } : {}),
          ...(host ? { host } : {}),
        }
      : null;
  const ticket = (ticketId: string, projectId?: string): LinkTarget | null => {
    const owner =
      projectId ?? (ticketKey.test(ticketId) ? ticketId.slice(0, ticketId.lastIndexOf("-")) : "");
    return owner
      ? { tab: "Projects", projectId: owner, ticketId, ...(commentId ? { commentId } : {}) }
      : null;
  };
  const project = first === "projects" ? second : undefined;
  const peek = query.get("peek");
  if (peek) return wrap(ticket(peek, query.get("peekProject") || project));
  if (project)
    return wrap(
      third === "tickets" && fourth
        ? ticket(fourth, project)
        : {
            tab: "Projects",
            projectId: project,
            ...(third === "planning" ? { collection: "planning" } : {}),
          },
    );
  if ((first === "tickets" || first === "ticket") && second && ticketKey.test(second))
    return wrap(ticket(second));
  if (first && segments.length === 1 && ticketKey.test(first)) return wrap(ticket(first));
  if (!first) return wrap({ tab: "Projects" });
  const tab = linkTabs[first];
  return wrap(tab ? { tab } : null);
}
export function linkTarget(url: string): LinkTarget | null {
  return parseAppLink(url)?.target ?? null;
}
export function linkMatchesInstance(
  link: ParsedAppLink,
  baseUrl: string,
  intendedOrigin?: string,
): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    const baseOrigin = parsed.origin.toLowerCase();
    const baseHost = parsed.host.toLowerCase();
    const baseHostname = parsed.hostname.toLowerCase();
    if (link.origin) return link.origin === baseOrigin;
    if (link.host) return link.host === baseHost || link.host === baseHostname;
    if (intendedOrigin) return intendedOrigin === baseOrigin;
    return true;
  } catch {
    return false;
  }
}
export function pendingLinkLabel(target: LinkTarget): string | null {
  if (target.tab !== "Projects") return target.tab;
  return target.ticketId ?? target.projectId ?? null;
}

export type LinkSource = {
  getInitialURL: () => Promise<string | null>;
  subscribe: (listener: (url: string) => void) => () => void;
};
export type PendingLink = {
  id: number;
  link: ParsedAppLink;
  intendedOrigin?: string;
  source: "cold" | "warm";
};
export type LinkClearReason = "cancel" | "sign_out" | "instance_switch";

// Owns cold and warm URL delivery above sign-in so a tapped ticket survives authentication for
// its intended instance, consumes once, and clears on cancellation, sign-out or instance switch.
export function createLinkController(
  source: LinkSource,
  options?: { now?: () => number; coldEchoWindowMs?: number },
) {
  const now = options?.now ?? Date.now;
  const coldEchoWindowMs = options?.coldEchoWindowMs ?? 1000;
  let pending: PendingLink | null = null;
  let nextId = 0;
  let initialized = false;
  let currentOrigin: string | undefined;
  let signedIn = false;
  let initialChecked = false;
  let warmReceived = false;
  let lastColdConsumed: { url: string; at: number } | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const receive = (url: string, delivery: "cold" | "warm"): boolean => {
    if (disposed) return false;
    const parsed = parseAppLink(url);
    if (!parsed) return false;
    if (initialized && currentOrigin && !linkMatchesInstance(parsed, currentOrigin)) return false;
    if (delivery === "warm") {
      warmReceived = true;
      if (
        lastColdConsumed &&
        lastColdConsumed.url === parsed.url &&
        now() - lastColdConsumed.at <= coldEchoWindowMs &&
        !pending
      ) {
        lastColdConsumed = null;
        return false;
      }
      lastColdConsumed = null;
    }
    if (pending && pending.link.url === parsed.url) return false;
    const intendedOrigin =
      !parsed.origin && !parsed.host && currentOrigin ? currentOrigin : undefined;
    nextId += 1;
    pending = {
      id: nextId,
      link: parsed,
      ...(intendedOrigin ? { intendedOrigin } : {}),
      source: delivery,
    };
    notify();
    return true;
  };
  return {
    start() {
      disposed = false;
      const unsubscribe = source.subscribe((url) => {
        receive(url, "warm");
      });
      if (!initialChecked) {
        initialChecked = true;
        void source
          .getInitialURL()
          .then((url) => {
            if (!disposed && url && !warmReceived) receive(url, "cold");
          })
          .catch(() => {});
      }
      return () => {
        disposed = true;
        unsubscribe();
      };
    },
    receive(url: string) {
      return receive(url, "warm");
    },
    setInstance(baseUrl?: string) {
      const nextOrigin = baseUrl ? (normalizeOrigin(baseUrl) ?? undefined) : undefined;
      if (initialized && currentOrigin !== nextOrigin) {
        const hadInstance = currentOrigin !== undefined;
        currentOrigin = nextOrigin;
        if (hadInstance) {
          lastColdConsumed = null;
          if (pending) {
            pending = null;
            notify();
          }
          return;
        }
      } else {
        currentOrigin = nextOrigin;
      }
      initialized = true;
      if (pending && nextOrigin) {
        if (!linkMatchesInstance(pending.link, nextOrigin, pending.intendedOrigin)) {
          pending = null;
          notify();
        } else if (!pending.link.origin && !pending.link.host && !pending.intendedOrigin) {
          pending = { ...pending, intendedOrigin: nextOrigin };
          notify();
        }
      }
    },
    setSignedIn(nextSignedIn: boolean) {
      const wasSignedIn = signedIn;
      signedIn = nextSignedIn;
      if (wasSignedIn && !nextSignedIn) {
        lastColdConsumed = null;
        if (pending) {
          pending = null;
          notify();
        }
      }
    },
    clear(_reason: LinkClearReason) {
      lastColdConsumed = null;
      if (!pending) return;
      pending = null;
      notify();
    },
    peek(baseUrl?: string): PendingLink | null {
      if (!pending) return null;
      if (baseUrl && !linkMatchesInstance(pending.link, baseUrl, pending.intendedOrigin))
        return null;
      return pending;
    },
    consume(baseUrl: string): PendingLink | null {
      if (!pending) return null;
      if (!linkMatchesInstance(pending.link, baseUrl, pending.intendedOrigin)) {
        pending = null;
        notify();
        return null;
      }
      const next = pending;
      pending = null;
      lastColdConsumed = next.source === "cold" ? { url: next.link.url, at: now() } : null;
      notify();
      return next;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export type LinkController = ReturnType<typeof createLinkController>;
export const LinkControllerContext = createContext<LinkController | null>(null);

export function isTicketMissingError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 404 ||
      error.code === "not_found" ||
      error.status === 403 ||
      error.code === "forbidden")
  );
}
export function shouldRetryTicketQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status < 500) return false;
  return failureCount < 1;
}
export function relocationTarget(
  currentProjectId: string,
  currentTicketId: string,
  resolved: Output<"resolve_ticket"> | undefined,
  alreadyRelocated = false,
): { projectId: string; ticketId: string } | null {
  if (alreadyRelocated || !resolved) return null;
  if (resolved.project.id === currentProjectId && resolved.ticket.id === currentTicketId)
    return null;
  return { projectId: resolved.project.id, ticketId: resolved.ticket.id };
}

export type TicketResolutionClient = {
  getTicket: (input: { projectId: string; ticketId: string }) => Promise<Output<"get_ticket">>;
  resolveTicket: (input: { ticketId: string }) => Promise<Output<"resolve_ticket">>;
};
export type TicketResolutionResult =
  | {
      status: "found";
      projectId: string;
      projectName?: string;
      ticketId: string;
      commentId?: string;
      relocated: boolean;
      ticket: Ticket;
    }
  | {
      status: "unavailable";
      projectId: string;
      ticketId: string;
      commentId?: string;
    }
  | {
      status: "retryable";
      projectId: string;
      ticketId: string;
      commentId?: string;
      error: unknown;
    };

// Resolves a ticket destination before navigation so relocated keys and IDs land on their
// current project while offline failures stay retryable and deleted/denied links terminate safely.
export async function resolveTicketLink(
  client: TicketResolutionClient,
  target: { projectId: string; ticketId: string; commentId?: string },
  projects?: readonly { id: string; key: string }[],
  options?: { alreadyRelocated?: boolean },
): Promise<TicketResolutionResult> {
  const matched = projects?.find(
    (project) => project.id === target.projectId || project.key === target.projectId.toUpperCase(),
  );
  const initialProjectId = matched?.id ?? target.projectId;
  const comment = target.commentId ? { commentId: target.commentId } : {};
  let attemptedDirect = false;
  if (matched || !projects) {
    attemptedDirect = true;
    try {
      const response = await client.getTicket({
        projectId: initialProjectId,
        ticketId: target.ticketId,
      });
      return {
        status: "found",
        projectId: response.ticket.projectId,
        ticketId: response.ticket.id,
        ...comment,
        relocated: false,
        ticket: response.ticket,
      };
    } catch (error) {
      if (!isTicketMissingError(error)) {
        return {
          status: "retryable",
          projectId: initialProjectId,
          ticketId: target.ticketId,
          ...comment,
          error,
        };
      }
    }
  }
  if (options?.alreadyRelocated) {
    return {
      status: "unavailable",
      projectId: initialProjectId,
      ticketId: target.ticketId,
      ...comment,
    };
  }
  try {
    const resolved = await client.resolveTicket({ ticketId: target.ticketId });
    const next = relocationTarget(
      attemptedDirect ? initialProjectId : "",
      attemptedDirect ? target.ticketId : "",
      resolved,
      false,
    );
    if (!next) {
      return {
        status: "unavailable",
        projectId: initialProjectId,
        ticketId: target.ticketId,
        ...comment,
      };
    }
    return {
      status: "found",
      projectId: next.projectId,
      projectName: resolved.project.name,
      ticketId: next.ticketId,
      ...comment,
      relocated: true,
      ticket: resolved.ticket,
    };
  } catch (error) {
    if (isTicketMissingError(error)) {
      return {
        status: "unavailable",
        projectId: initialProjectId,
        ticketId: target.ticketId,
        ...comment,
      };
    }
    return {
      status: "retryable",
      projectId: initialProjectId,
      ticketId: target.ticketId,
      ...comment,
      error,
    };
  }
}

export type MobileWindowMode =
  | { kind: "around"; commentId: string }
  | { kind: "unread" }
  | { kind: "before"; commentId: string; offset: number }
  | { kind: "after"; commentId: string; offset: number }
  | { kind: "offset"; offset: number };

export function initialDiscussionWindow(commentId?: string): MobileWindowMode {
  return commentId ? { kind: "around", commentId } : { kind: "unread" };
}

export function discussionWindowQueryInput(
  projectId: string,
  ticketId: string,
  windowMode: MobileWindowMode,
): Input<"list_comments"> {
  if (windowMode.kind === "around")
    return { projectId, ticketId, aroundCommentId: windowMode.commentId };
  if (windowMode.kind === "unread") return { projectId, ticketId, aroundUnread: true };
  if (windowMode.kind === "before")
    return {
      projectId,
      ticketId,
      beforeCommentId: windowMode.commentId,
      offset: windowMode.offset,
    };
  if (windowMode.kind === "after")
    return { projectId, ticketId, afterCommentId: windowMode.commentId, offset: windowMode.offset };
  return { projectId, ticketId, offset: windowMode.offset };
}
export function projectSettingsSections(access: { canManage: boolean; canShare: boolean }) {
  return projectSections.filter(
    (section) =>
      (section !== "integrations" && section !== "calendar") ||
      (section === "integrations" && access.canManage) ||
      (section === "calendar" && access.canShare),
  );
}
export type ScreenProps<K extends keyof Routes> = NativeStackScreenProps<Routes, K>;
// Each settings page owns its native scroll view, momentum and unsaved form state.
export function settingsRouteId({
  params,
}: {
  params:
    | Routes["AccountSettings"]
    | Routes["WorkspaceSettings"]
    | Routes["ProjectSettings"]
    | Routes["Administration"];
}) {
  return JSON.stringify([
    "projectId" in params ? params.projectId : "workspaceId" in params ? params.workspaceId : null,
    params.section ?? "general",
  ]);
}
export const SettingsSidebarVisible = createContext(false);
export const WideNavigation = createContext(false);
// Independent sheets target the browsing stack that opened them.
export const MainNavigation = createContext<Pick<
  NativeStackNavigationProp<Routes>,
  "navigate" | "goBack" | "dispatch"
> | null>(null);
// A native sheet must finish dismissing before UIKit can present a root editor modal.
export const AfterSheet = createContext<((action: () => void) => void) | null>(null);
export function useAppNavigation() {
  const navigation = useContext(MainNavigation),
    afterSheet = useContext(AfterSheet);
  if (!navigation) throw new Error("The main navigation is unavailable");
  return useMemo<typeof navigation>(() => {
    if (!afterSheet) return navigation;
    return {
      ...navigation,
      navigate: (...args) => {
        const route = args[0],
          name = typeof route === "string" ? route : route?.name;
        const action = () => {
          Reflect.apply(navigation.navigate, navigation, args);
        };
        if (name === "Edit") afterSheet(action);
        else action();
      },
    };
  }, [navigation, afterSheet]);
}
export type ProjectContext = {
  location: Routes["Tickets"];
  filters: Omit<Input<"list_tickets">, "projectId" | "limit" | "offset">;
  query: string;
  anchor: Date;
  selectedTicketId: string | undefined;
  selectedCommentId: string | undefined;
  selectedRelocated: boolean;
  secondaryVisible: boolean;
  sidebarHidden: boolean;
  scrollOffset: number;
  collapsedSections: Partial<Record<"all" | "planning", string[]>>;
};
// Account-owned, like the private query cache. Never persists ticket records or bulk selection.
export function createProjectContexts() {
  const entries = new Map<string, Partial<ProjectContext>>();
  const searches = new Map<string, string>();
  let cleared = false;
  return {
    get: (projectId: string) => entries.get(projectId),
    recent: () =>
      [...entries.keys()].reduceRight<string[]>((result, id) => {
        result.push(id);
        return result;
      }, []),
    touch(projectId: string) {
      if (!cleared) {
        const entry = entries.get(projectId) ?? {};
        entries.delete(projectId);
        entries.set(projectId, entry);
      }
    },
    save(projectId: string, patch: Partial<ProjectContext>) {
      if (!cleared) entries.set(projectId, { ...entries.get(projectId), ...patch });
    },
    search: (workspaceId: string, page: string) => searches.get(`${workspaceId}:${page}`) ?? "",
    saveSearch(workspaceId: string, page: string, query: string) {
      if (!cleared) searches.set(`${workspaceId}:${page}`, query);
    },
    clear() {
      cleared = true;
      entries.clear();
      searches.clear();
    },
  };
}
export const ProjectNavigation = createContext<{
  currentProjectId: string | undefined;
  // The project this account last had open; undefined until the device has answered.
  storedProjectId: string | null | undefined;
  showProjects: () => void;
  selectProject: (projectId: string, settings?: boolean) => void;
  selectWorkspace: (workspaceId: string, options?: { reset?: boolean }) => void;
  workspaceSettings: (workspaceId: string) => void;
  createWorkspace: () => void;
  openTicket: (
    params: Routes["Ticket"],
    options?: {
      replace?: boolean;
      collection?: "all" | "planning";
      projectName?: string;
      focusTab?: boolean;
    },
  ) => void;
  contexts: ReturnType<typeof createProjectContexts>;
} | null>(null);
export function useProjectNavigation() {
  const value = useContext(ProjectNavigation);
  if (!value) throw new Error("Project navigation is unavailable");
  return value;
}

// Search has temporary disclosure choices; clearing it restores the ordinary work list.
export function useSectionDisclosure(
  query: string,
  setQuery: (value: string) => void,
  initial: Partial<Record<string, string[]>> = {},
  scope = "default",
) {
  const [normal, setNormal] = useState(() =>
    Object.fromEntries(Object.entries(initial).map(([key, ids]) => [key, new Set(ids)])),
  );
  const normalCollapsed = useMemo(() => normal[scope] ?? new Set<string>(), [normal, scope]);
  const [search, setSearch] = useState<{ query: string; scope: string; ids: Set<string> }>({
    query: "",
    scope,
    ids: new Set(),
  });
  const collapsed = query.trim()
    ? search.query === query && search.scope === scope
      ? search.ids
      : new Set<string>()
    : normalCollapsed;
  const onQuery = useCallback(
    (value: string) => {
      setQuery(value);
      setSearch({ query: value, scope, ids: new Set() });
    },
    [setQuery, scope],
  );
  const changeCollapsed = useCallback(
    (ids: Set<string>) => {
      if (query.trim()) setSearch({ query, scope, ids });
      else setNormal((previous) => ({ ...previous, [scope]: ids }));
    },
    [query, scope],
  );
  return { normalCollapsed, collapsed, onQuery, changeCollapsed };
}

// Local search is requested from native actions and collapses with its owning scroller.
export function useHeaderSearch(
  query: string,
  onChange: (value: string) => void,
  placeholder: string,
  persistent = false,
  onSubmit?: () => void,
) {
  const wide = useContext(WideNavigation);
  const [handle] = useState(() => createSearchBarHandle(query));
  const [searching, setSearching] = useState(false),
    [visible, setVisible] = useState(false),
    focused = useRef(false);
  useLayoutEffect(() => handle.updateText(query), [handle, query]);
  useLayoutEffect(() => {
    if (!visible) return undefined;
    // UIKit attaches the search controller after the navigation options commit.
    // A ref can exist before its search field is able to become first responder.
    const frame = requestAnimationFrame(() => handle.focus());
    return () => cancelAnimationFrame(frame);
  }, [visible, handle]);
  const options = useMemo<SearchBarProps>(
    () => ({
      ref: handle.ref,
      placement: wide ? "integrated" : "stacked",
      hideWhenScrolling: !persistent && !wide,
      hideNavigationBar: !wide,
      autoCapitalize: "none",
      autoFocus: true,
      placeholder,
      onChangeText: (event) => onChange(event.nativeEvent.text),
      onSearchButtonPress: onSubmit,
      onFocus: () => {
        focused.current = true;
        setSearching(true);
      },
      onBlur: () => {
        setSearching(false);
        if (focused.current) {
          focused.current = false;
          setVisible(false);
        }
      },
      onCancelButtonPress: () => {
        handle.ref.current?.setText("");
        onChange("");
        setSearching(false);
        setVisible(false);
      },
    }),
    [handle, onChange, onSubmit, placeholder, persistent, wide],
  );
  const setText = useCallback(
    (value: string) => {
      handle.ref.current?.setText(value);
      onChange(value);
    },
    [handle, onChange],
  );
  const open = useCallback(() => {
    handle.focus();
    setVisible(true);
  }, [handle]);
  return { options: visible || persistent ? options : undefined, setText, searching, open };
}

declare global {
  namespace ReactNavigation {
    interface RootParamList extends Routes {}
  }
}

// Native headers mount after setOptions. Restore text when their imperative handle connects,
// rather than depending on a screen effect that may run before the control exists.
export function createSearchBarHandle(initialText: string) {
  let text = initialText,
    commands: SearchBarCommands | null = null,
    initialized = false,
    focusRequested = false;
  return {
    focus() {
      if (commands) commands.focus();
      else focusRequested = true;
    },
    ref: {
      get current() {
        return commands;
      },
      set current(next: SearchBarCommands | null) {
        commands = next;
        // Screens refreshes its imperative handle on render. Restore only on a new control,
        // otherwise a query update can overwrite characters still being typed natively.
        if (next && !initialized) {
          initialized = true;
          next.setText(text);
        }
        if (next && focusRequested) {
          focusRequested = false;
          next.focus();
        }
        if (!next)
          queueMicrotask(() => {
            if (!commands) initialized = false;
          });
      },
    },
    updateText(value: string) {
      text = value;
    },
  };
}

import type { ReservedRegion } from "react-native-reserved-regions";
import type { TicketLayout } from "@kanvil/contracts/navigation";

type Rect = ReservedRegion["frame"];
type Bounds = Pick<Rect, "width" | "height">;
export const minimumPrimary = 280,
  minimumSecondary = 320;
export const splitResizeTarget = 44;
export function primaryPaneWidth(bounds: Bounds, preferred: number, minimum = minimumPrimary) {
  return Math.min(Math.max(minimum, preferred), Math.max(minimum, bounds.width - minimumSecondary));
}
const fullRect = (bounds: Bounds) => ({ x: 0, y: 0, ...bounds });
const collapsed = (rect: Rect) => ({ collapsed: true, primary: rect, secondary: rect });
function divisionLayout(bounds: Bounds, regions: readonly ReservedRegion[]) {
  const full = fullRect(bounds);
  for (const region of regions) {
    if (region.kind !== "division") continue;
    const fold = region.frame,
      vertical = fold.height > fold.width;
    const start = vertical ? fold.x : fold.y,
      gap = vertical ? fold.width : fold.height;
    const length = vertical ? bounds.width : bounds.height;
    // Ignore an old display's measurement while the new viewport is being laid out.
    if (start <= 0 || gap < 0 || start + gap >= length) continue;
    return {
      primary: vertical ? { ...full, width: start } : { ...full, height: start },
      secondary: vertical
        ? { ...full, x: start + gap, width: length - start - gap }
        : { ...full, y: start + gap, height: length - start - gap },
      primarySpace: start,
      secondarySpace: length - start - gap,
    };
  }
  return null;
}
const larger = (first: Rect, second: Rect) =>
  first.width * first.height >= second.width * second.height ? first : second;

// Forms and single lists occupy one usable facet while the fold is active.
export function usableViewport(bounds: Bounds, regions: readonly ReservedRegion[]) {
  const division = divisionLayout(bounds, regions);
  if (!division) return fullRect(bounds);
  // Reading and editing belong on the trailing facet; a constrained fold still needs room.
  return division.secondarySpace >= minimumSecondary
    ? division.secondary
    : larger(division.primary, division.secondary);
}
// Region frames and the viewport use the same provider-local coordinates, after bar insets.
export function paneLayout(
  bounds: Bounds,
  regions: readonly ReservedRegion[],
  enabled = true,
  preferredWidth?: number,
  minimumWidth = minimumPrimary,
) {
  if (!enabled) return collapsed(fullRect(bounds));
  const division = divisionLayout(bounds, regions);
  if (division) {
    const { primary, secondary, primarySpace, secondarySpace } = division;
    if (primarySpace < minimumWidth || secondarySpace < minimumSecondary)
      return collapsed(larger(primary, secondary));
    return { collapsed: false, primary, secondary };
  }
  const full = fullRect(bounds);
  if (bounds.width < minimumWidth + minimumSecondary) return collapsed(full);
  const width = primaryPaneWidth(
    bounds,
    preferredWidth ?? Math.min(420, bounds.width * 0.42),
    minimumWidth,
  );
  return {
    collapsed: false,
    resizable: true,
    primary: { ...full, width },
    secondary: { ...full, x: width, width: bounds.width - width },
  };
}

// A compact flow reserves the measured overflow label; a long first item still wraps fully.
export function inlineItemCount(
  widths: readonly number[],
  available: number,
  overflow: number,
  gap = 5,
) {
  if (!widths.length || available <= 0) return 0;
  if (widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1) <= available)
    return widths.length;
  let used = 0,
    count = 0;
  for (const width of widths) {
    const next = used + (count ? gap : 0) + width;
    if (next + gap + overflow > available) break;
    used = next;
    count++;
  }
  return Math.max(1, count);
}

// The section pinned at a line: the last heading at or above it, moved up by however far the
// next heading has come within its height.
export function pinnedSection(
  headings: readonly number[],
  line: number,
  position: (index: number) => number | undefined,
  size: (index: number) => number,
) {
  let index = -1,
    next: number | undefined;
  for (const heading of headings) {
    if ((position(heading) ?? Infinity) > line) {
      next = heading;
      break;
    }
    index = heading;
  }
  const arriving = next === undefined ? undefined : position(next);
  return {
    index,
    shift: index < 0 || arriving === undefined ? 0 : Math.min(0, arriving - line - size(index)),
  };
}

export type TicketDestination = {
  projectId: string;
  ticketId: string;
  commentId?: string;
  relocated?: boolean;
};

export type ProjectsRoutePlan =
  | {
      mode: "split";
      projectId: string;
      collection?: "all" | "planning";
      layout?: TicketLayout;
      selectedTicketId: string;
      selectedCommentId?: string;
      selectedRelocated?: boolean;
    }
  | {
      mode: "stack";
      projectId: string;
      collection?: "all" | "planning";
      layout?: TicketLayout;
      ticket: TicketDestination;
    };

export function splitEligibleLayout(
  layout?: TicketLayout,
  collection?: "all" | "planning",
): boolean {
  const effective = collection === "planning" ? "list" : (layout ?? "list");
  return effective === "list" || effective === "board";
}

export function canUseSplitPane(
  bounds: Bounds,
  regions: readonly ReservedRegion[],
  options: {
    splitSupported?: boolean;
    layout?: TicketLayout;
    collection?: "all" | "planning";
    preferredWidth?: number;
    minimumWidth?: number;
  } = {},
): boolean {
  if (options.splitSupported === false) return false;
  if (!splitEligibleLayout(options.layout, options.collection)) return false;
  return !paneLayout(bounds, regions, true, options.preferredWidth, options.minimumWidth).collapsed;
}

// Routes a ticket into the project's split pane when the active display fits both panes, or
// pushes it above the project's list on compact displays so Back returns to that project.
export function planTicketNavigation(
  destination: TicketDestination,
  options: {
    useSplitPane: boolean;
    collection?: "all" | "planning" | undefined;
    layout?: TicketLayout | undefined;
  },
): ProjectsRoutePlan {
  const { projectId, ticketId, commentId, relocated } = destination;
  const split = options.useSplitPane && splitEligibleLayout(options.layout, options.collection);
  if (split)
    return {
      mode: "split",
      projectId,
      ...(options.collection ? { collection: options.collection } : {}),
      ...(options.layout ? { layout: options.layout } : {}),
      selectedTicketId: ticketId,
      ...(commentId ? { selectedCommentId: commentId } : {}),
      ...(relocated ? { selectedRelocated: true } : {}),
    };
  return {
    mode: "stack",
    projectId,
    ...(options.collection ? { collection: options.collection } : {}),
    ...(options.layout ? { layout: options.layout } : {}),
    ticket: {
      projectId,
      ticketId,
      ...(commentId ? { commentId } : {}),
      ...(relocated ? { relocated: true } : {}),
    },
  };
}

export type TicketsRouteSummary = {
  name: "Tickets";
  params: {
    projectId: string;
    layout?: TicketLayout | undefined;
    collection?: "all" | "planning" | undefined;
  };
};

export type TicketRouteSummary = {
  name: "Ticket";
  params: TicketDestination;
};

export type StackRouteSummary =
  | TicketsRouteSummary
  | TicketRouteSummary
  | {
      name:
        | "Home"
        | "Edit"
        | "WorkspaceSettings"
        | "ProjectSettings"
        | "AccountSettings"
        | "Administration"
        | "CreateWorkspace"
        | "Import";
      params?: unknown;
    };

export type LayoutTransition =
  | { action: "none" }
  | { action: "promoteToSplit"; target: TicketDestination; focusTab: boolean }
  | { action: "pushCompactTicket"; target: TicketDestination };

// Preserves the active ticket and comment anchor across fold/unfold and window-width changes.
export function reconcileTicketLayoutChange(input: {
  routes: readonly StackRouteSummary[];
  useSplitPane: boolean;
  activeTab?: string | undefined;
  selectedTicketId?: string | undefined;
  selectedCommentId?: string | undefined;
  selectedRelocated?: boolean | undefined;
  secondaryVisible?: boolean | undefined;
  sameProject?: (first: string, second: string) => boolean;
}): LayoutTransition {
  const { routes, useSplitPane, sameProject = (a, b) => a === b } = input;
  if (useSplitPane) {
    if (routes.length !== 2) return { action: "none" };
    const [first, second] = routes;
    if (first?.name !== "Tickets" || second?.name !== "Ticket") return { action: "none" };
    if (!splitEligibleLayout(first.params.layout, first.params.collection))
      return { action: "none" };
    if (!sameProject(first.params.projectId, second.params.projectId)) return { action: "none" };
    return {
      action: "promoteToSplit",
      focusTab: input.activeTab === undefined || input.activeTab === "Projects",
      target: {
        projectId: first.params.projectId,
        ticketId: second.params.ticketId,
        ...(second.params.commentId ? { commentId: second.params.commentId } : {}),
        ...(second.params.relocated ? { relocated: true } : {}),
      },
    };
  }
  const top = routes.at(-1);
  if (top?.name !== "Tickets" || !input.secondaryVisible || !input.selectedTicketId)
    return { action: "none" };
  return {
    action: "pushCompactTicket",
    target: {
      projectId: top.params.projectId,
      ticketId: input.selectedTicketId,
      ...(input.selectedCommentId ? { commentId: input.selectedCommentId } : {}),
      ...(input.selectedRelocated ? { relocated: true } : {}),
    },
  };
}

import {
  createContext,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Link, useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import { Maximize2, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Button, EmptyState, IconButton, Loading } from "../ui.tsx";
import { previewSearchSchema } from "../search.ts";
import { useSheetRecord } from "../hooks/use-sheet-record.ts";

// A ticket a reference names, with an optional anchor such as a comment.
export interface PreviewTarget {
  ticketId: string;
  projectId?: string | undefined;
  hash?: string | undefined;
}
// A page's ordered tickets, such as a list or the Inbox. A preview of one of them steps through
// the rest with J and K and returns focus to its row.
export interface PreviewCollection {
  order: string[];
  open: (ticketId: string) => void;
  returnFocus: (ticketId: string) => HTMLElement | null;
}
// What the detail inside the sheet can do: step through the collection it came from, follow a
// moved ticket, and close.
export interface TicketPreview {
  order: string[];
  open: (ticketId: string) => void;
  follow: (target: PreviewTarget) => void;
  close: () => void;
}
interface Controller {
  shared: boolean;
  open: (target: PreviewTarget, origin?: HTMLElement | null) => void;
  register: (collection: PreviewCollection) => () => void;
}
const PreviewContext = createContext<Controller | null>(null);
export const useTicketPreview = () => useContext(PreviewContext);

// Opens the sheet on an ordinary click of a link to a ticket; modified clicks keep the link's
// own full-page href. `shared` links preview only under the public layout's controller.
export function usePreviewClick(shared = false) {
  const controller = useTicketPreview();
  return (event: MouseEvent<HTMLElement>, target: PreviewTarget) => {
    if (
      !controller ||
      controller.shared !== shared ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    controller.open(target, event.currentTarget);
  };
}

// Registers the page's collection while it is mounted, so previews of its tickets keep its order.
export function usePreviewCollection(
  order: string[],
  open: (ticketId: string) => void,
  returnFocus: (ticketId: string) => HTMLElement | null,
) {
  const register = useTicketPreview()?.register;
  const handlers = useRef({ open, returnFocus });
  useEffect(() => {
    handlers.current = { open, returnFocus };
  });
  const key = useMemo(() => order.join("\n"), [order]);
  useEffect(
    () =>
      register?.({
        order: key ? key.split("\n") : [],
        open: (id) => handlers.current.open(id),
        returnFocus: (id) => handlers.current.returnFocus(id),
      }),
    [register, key],
  );
}

// The sheet's header actions: the ticket's canonical full page, and Close.
export function PreviewActions({
  projectId,
  ticketId,
  shared = false,
  preview,
}: {
  projectId: string;
  ticketId: string;
  shared?: boolean;
  preview: TicketPreview;
}) {
  const hash = useRouterState({ select: (state) => state.location.hash });
  return (
    <>
      <IconButton
        label={t("detail.page.openFullPage")}
        render={
          <Link
            to={
              shared
                ? "/public/projects/$projectId/tickets/$ticketId"
                : "/projects/$projectId/tickets/$ticketId"
            }
            params={{ projectId, ticketId }}
            {...(hash ? { hash } : {})}
          />
        }
      >
        <Maximize2 />
      </IconButton>
      <IconButton label={t("detail.page.closePreview")} shortcut="Esc" onClick={preview.close}>
        <X />
      </IconButton>
    </>
  );
}
const previewEntry = "kanvilPreview";
type PreviewNavigation = {
  navigate: ReturnType<typeof useNavigate>;
  routeProject: string | undefined;
  replace: boolean;
};
// Retaining this navigation port must not retain a render's old collection/model.
class PreviewOpener {
  #navigation: PreviewNavigation;
  #setOrigin: (origin: HTMLElement | null) => void;
  constructor(navigation: PreviewNavigation, setOrigin: (origin: HTMLElement | null) => void) {
    this.#navigation = navigation;
    this.#setOrigin = setOrigin;
  }
  update(navigation: PreviewNavigation) {
    this.#navigation = navigation;
  }
  open = (next: PreviewTarget, from?: HTMLElement | null) => {
    const { navigate, routeProject, replace } = this.#navigation;
    if (!replace) this.#setOrigin(from ?? null);
    void navigate({
      to: ".",
      search: (current) => ({
        ...current,
        peek: next.ticketId,
        peekProject: next.projectId === routeProject ? undefined : next.projectId,
      }),
      hash: next.hash ?? "",
      state: (current) => (replace ? current : { ...current, [previewEntry]: true }),
      replace,
    });
  };
}

// The one ticket sheet of a layout. The previewed ticket rides in the URL (`peek`, plus
// `peekProject` when it is not the route's project, and the anchor as the hash), so refresh,
// history, and a copied link agree, and the page below stays mounted with its own state.
export function TicketPreviewController({
  shared = false,
  content: Content,
  children,
}: {
  shared?: boolean;
  // The detail the sheet shows: the member ticket, or the public projection of a shared one.
  content: ComponentType<{ projectId: string; ticketId: string; preview: TicketPreview }>;
  children: ReactNode;
}) {
  const router = useRouter(),
    navigate = useNavigate();
  const { projectId: routeProject } = useParams({ strict: false });
  const search = previewSearchSchema.parse(
    useRouterState({ select: (state) => state.location.search }),
  );
  const target = search.peek
    ? { id: search.peek, projectId: search.peekProject ?? routeProject }
    : undefined;
  // The last ticket stays rendered while the sheet closes.
  const { shown, settled } = useSheetRecord(target, (next) => `${next.projectId}:${next.id}`);
  const [collection, setCollection] = useState<PreviewCollection | null>(null);
  // The control that opened the sheet.
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  // A sheet already open changes its ticket in place; opening one adds a history entry marked in
  // its state, which survives a reload. Closing steps back over a marked entry, so Back and
  // Escape agree; a copied link has no entry below it to return to.
  const [opener] = useState(
    () => new PreviewOpener({ navigate, routeProject, replace: !!search.peek }, setOrigin),
  );
  useLayoutEffect(
    () => opener.update({ navigate, routeProject, replace: !!search.peek }),
    [opener, navigate, routeProject, search.peek],
  );
  const open = opener.open;
  function close() {
    if (previewEntry in router.history.location.state) router.history.back();
    else
      void navigate({
        to: ".",
        search: (current) => ({ ...current, peek: undefined, peekProject: undefined }),
        hash: "",
        replace: true,
      });
  }
  // Stable, so a page registers its collection once per change of order.
  const [register] = useState(() => (next: PreviewCollection) => {
    setCollection(next);
    return () => setCollection((current) => (current === next ? null : current));
  });
  const listed = !!shown && !!collection?.order.includes(shown.id);
  const preview: TicketPreview = {
    order: listed && collection ? collection.order : [],
    open: (ticketId) => (listed && collection ? collection.open(ticketId) : undefined),
    follow: (next) => open(next),
    close,
  };
  // Focus returns to the collection's row of the ticket last shown, which J and K may have
  // changed, then to the control that opened the sheet, then to the page.
  const returnFocus = () =>
    (listed && shown ? collection?.returnFocus(shown.id) : null) ??
    (origin?.isConnected ? origin : null) ??
    document.getElementById("main");
  return (
    <PreviewContext value={{ shared, open, register }}>
      {children}
      <Sheet
        open={!!target}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        onOpenChangeComplete={settled}
      >
        <SheetContent
          aria-label={t("detail.page.preview")}
          showCloseButton={false}
          // The page stays readable beside the preview, so the backdrop only dims it.
          overlayClassName="supports-backdrop-filter:backdrop-blur-none"
          className="w-full! gap-0 outline-none sm:max-w-[960px]!"
          finalFocus={() => returnFocus() ?? true}
        >
          <div className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pt-3 pb-8 max-[650px]:px-4">
            {shown &&
              (shown.projectId ? (
                <Suspense fallback={<Loading />}>
                  <Content
                    key={`${shown.projectId}:${shown.id}`}
                    projectId={shown.projectId}
                    ticketId={shown.id}
                    preview={preview}
                  />
                </Suspense>
              ) : (
                <EmptyState title={t("detail.page.unavailable")}>
                  <p>{t("detail.page.noProject")}</p>
                  <Button onClick={close}>{t("detail.page.closePreview")}</Button>
                </EmptyState>
              ))}
          </div>
        </SheetContent>
      </Sheet>
    </PreviewContext>
  );
}

import { Fragment, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { nextClaimExpiry, scheduleClaimExpiryRefresh } from "@kanvil/client/refresh";
import {
  closedStates,
  readinessReasonText,
  readinessRowItems,
  type Readiness,
  type TicketListRow,
} from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { TicketLink } from "./ticket-link.tsx";

const splitTemplate = (template: string) => {
  const at = template.indexOf("\u0000");
  return at < 0 ? [template, ""] : [template.slice(0, at), template.slice(at + 1)];
};

// Refreshes project ticket reads when a loaded active claim reaches its expiry timestamp,
// and periodically while viewing an expired-claim filter where active claims are hidden.
export function useClaimExpiryRefresh(
  projectId: string | undefined,
  entries: Iterable<{ readiness?: Readiness | undefined } | Readiness | null | undefined>,
  watchExpiredFilter = false,
) {
  const cache = useQueryClient();
  const expiry = nextClaimExpiry(entries);
  const triggered = useRef<number | null>(null);
  useEffect(() => {
    if (!projectId) return undefined;
    const schedule = scheduleClaimExpiryRefresh(cache, projectId, expiry, triggered, {
      watchExpiredFilter,
      isHidden: () => document.hidden,
    });
    const onVisibility = () => {
      if (!document.hidden && watchExpiredFilter) void schedule.invalidate();
    };
    if (watchExpiredFilter) document.addEventListener("visibilitychange", onVisibility);
    return () => {
      schedule.stop();
      if (watchExpiredFilter) document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cache, projectId, expiry, watchExpiredFilter]);
}

// Concise, scannable eligibility line for ticket list rows and board cards.
export function TicketReadinessSummary({
  ticket,
  eligibilityFiltered = false,
}: {
  ticket: Pick<TicketListRow, "status" | "archived" | "automationReady" | "readiness">;
  eligibilityFiltered?: boolean;
}) {
  if (!ticket.readiness) return null;
  const closed = closedStates.some((state) => state === ticket.status);
  const items = readinessRowItems(ticket.readiness, {
    archived: ticket.archived,
    includeRoutine: (!closed && ticket.automationReady) || eligibilityFiltered,
  });
  if (!items.length) return null;
  const [blockedPrefix, blockedSuffix] = splitTemplate(
    t("common.eligibilitySummary.blockedBy", { dependencies: "\u0000" }),
  );
  return (
    <div
      data-slot="ticket-readiness"
      className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-4 text-muted-foreground"
    >
      {items.map((item, index) => (
        <Fragment key={item.kind === "other" ? item.code : item.kind}>
          {index > 0 && <span aria-hidden="true">·</span>}
          {item.kind === "ready" ? (
            <span className="text-[var(--success)]">{item.text}</span>
          ) : item.kind === "recovery" ? (
            <span className="font-medium text-destructive" title={item.detail}>
              {item.text}
            </span>
          ) : item.kind === "claimed" ? (
            <span className="text-foreground/80">{item.text}</span>
          ) : item.kind === "hold" ? (
            <span className="max-w-[32ch] truncate text-[var(--warning)]" title={item.text}>
              {item.text}
            </span>
          ) : item.kind === "dependencies" ? (
            <span className="inline-flex flex-wrap items-center gap-x-1">
              {blockedPrefix}
              {item.links.map((link, linkIndex) => (
                <Fragment key={link.ticketId}>
                  {linkIndex > 0 && <span aria-hidden="true">,</span>}
                  <TicketLink
                    projectId={link.ticketProjectId}
                    ticketId={link.ticketId}
                    className="font-mono text-[11px] underline decoration-border underline-offset-2 hover:decoration-primary"
                  >
                    {link.ticketKey}
                  </TicketLink>
                </Fragment>
              ))}
              {item.restrictedCount > 0 && (
                <>
                  {item.links.length > 0 && <span aria-hidden="true">,</span>}
                  <span>
                    {t("common.eligibilitySummary.restrictedDependency", {
                      count: item.restrictedCount,
                    })}
                  </span>
                </>
              )}
              {blockedSuffix}
            </span>
          ) : (
            <span>{item.text}</span>
          )}
        </Fragment>
      ))}
    </div>
  );
}

// Detailed readiness reasons list for the ticket detail sidebar and preview sheet.
export function TicketReadinessList({
  readiness,
  worker,
}: {
  readiness: Readiness;
  worker?: string | undefined;
}) {
  if (!readiness.reasons.length) return null;
  const [dependencyPrefix, dependencySuffix] = splitTemplate(
    t("common.readinessReason.dependency", { key: "\u0000" }),
  );
  return (
    <ul>
      {readiness.reasons.map((reason, index) => (
        <li key={`${reason.code}:${reason.ticketId ?? index}`}>
          {reason.code === "dependency" &&
          !reason.restricted &&
          reason.ticketId &&
          reason.ticketKey &&
          reason.ticketProjectId ? (
            <>
              {dependencyPrefix}
              <TicketLink
                projectId={reason.ticketProjectId}
                ticketId={reason.ticketId}
                className="font-mono text-xs underline decoration-border underline-offset-2 hover:decoration-primary"
              >
                {reason.ticketKey}
              </TicketLink>
              {dependencySuffix}
            </>
          ) : (
            readinessReasonText(reason, worker)
          )}
        </li>
      ))}
    </ul>
  );
}

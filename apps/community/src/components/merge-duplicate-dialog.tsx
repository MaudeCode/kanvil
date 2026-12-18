import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "convex/react";
import { AlertCircle, ArrowLeft, GitMerge, RefreshCw, Search } from "lucide-react";
import { formatNumber, t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Button } from "@kanvil/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import { Textarea } from "@kanvil/ui/textarea";
import { api } from "../../convex/_generated/api";
import type { FeedbackItem } from "../../convex/exampleContent.ts";
import { COMMUNITY_MODERATION_LIMITS } from "../../convex/policy.ts";
import {
  extractCommunityError,
  formatCommunityError,
  mapCommunityAuthError,
} from "../lib/auth-client.ts";
import { KindBadge, StatusPill } from "./status-badge.tsx";

function createMergeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `merge-${crypto.randomUUID()}`;
  }
  return `merge-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function MergeDuplicateDialog({
  open,
  boardId,
  sourceItem,
  onOpenChange,
  onMerged,
}: {
  open: boolean;
  boardId: string;
  sourceItem: FeedbackItem;
  onOpenChange: (open: boolean) => void;
  onMerged: (destinationSlug: string) => void;
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDestinationId, setSelectedDestinationId] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [requestId, setRequestId] = useState<string>(() => createMergeRequestId());
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);

  const candidates = useQuery(
    api.merges.searchDestinations,
    open && selectedDestinationId === null
      ? {
          boardId,
          sourceItemId: sourceItem.id,
          ...(searchQuery.trim() ? { q: searchQuery.trim() } : {}),
        }
      : "skip",
  );

  const preview = useQuery(
    api.merges.preview,
    open && selectedDestinationId !== null
      ? {
          boardId,
          sourceItemId: sourceItem.id,
          destinationItemId: selectedDestinationId,
        }
      : "skip",
  );

  const commitMerge = useMutation(api.merges.commit);

  const reset = () => {
    setSearchQuery("");
    setSelectedDestinationId(null);
    setReason("");
    setRequestId(createMergeRequestId());
    setErrorMessage(null);
    setStaleConflict(false);
  };

  const selectDestination = (destinationId: string) => {
    setSelectedDestinationId(destinationId);
    setRequestId(createMergeRequestId());
    setErrorMessage(null);
    setStaleConflict(false);
  };

  const clearDestination = () => {
    if (busy) return;
    setSelectedDestinationId(null);
    setRequestId(createMergeRequestId());
    setErrorMessage(null);
    setStaleConflict(false);
  };

  const trimmedReason = reason.trim();
  const reasonInvalid =
    trimmedReason.length > 0 && trimmedReason.length < COMMUNITY_MODERATION_LIMITS.reasonMin;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || !preview.eligible || busy || reasonInvalid) return;
    setBusy(true);
    setErrorMessage(null);
    setStaleConflict(false);
    try {
      const result = await commitMerge({
        boardId,
        sourceItemId: preview.source.id,
        destinationItemId: preview.destination.id,
        confirmedDestinationId: preview.destination.id,
        expectedSourceVersion: preview.source.version,
        expectedDestinationVersion: preview.destination.version,
        expectedBoardVersion: preview.boardVersion,
        requestId,
        ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
      });
      reset();
      onOpenChange(false);
      onMerged(result.destinationSlug);
    } catch (error) {
      const extracted = extractCommunityError(error);
      const code = extracted.code.trim().toLowerCase();
      setStaleConflict(code === "version_conflict" || code === "merge_already_merged");
      setErrorMessage(formatCommunityError(error, "merge"));
    } finally {
      setBusy(false);
    }
  }

  const isBug = sourceItem.kind === "bug";
  const sourceSummary = (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {t("community.merge.sourceLabel")}
      </span>
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
        <span dir="auto" className="min-w-0 break-words">
          {sourceItem.title}
        </span>
        <KindBadge kind={sourceItem.kind} />
        <StatusPill status={sourceItem.status} />
      </div>
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (busy) return;
        if (!nextOpen) reset();
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="shrink-0 px-4 pt-4 pb-3 pr-10">
          <DialogTitle className="flex items-center gap-2">
            <GitMerge className="size-4 text-primary" aria-hidden="true" />
            <span>{t("community.merge.heading")}</span>
          </DialogTitle>
        </DialogHeader>

        {selectedDestinationId === null ? (
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
            {sourceSummary}

            <Separator />

            <div className="flex flex-col gap-3">
              <label
                htmlFor="community-merge-destination-search"
                className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
              >
                {t("community.merge.destinationLabel")}
              </label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  id="community-merge-destination-search"
                  type="search"
                  className="pl-8"
                  placeholder={t("community.merge.searchPlaceholder")}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
              </div>

              {candidates === undefined ? (
                <div
                  role="status"
                  className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
                >
                  <Spinner />
                  <span>{t("community.state.loading")}</span>
                </div>
              ) : candidates.length === 0 ? (
                <p className="py-4 text-sm text-muted-foreground">
                  {t("community.merge.noCandidates")}
                </p>
              ) : (
                <ul className="m-0 max-h-64 list-none divide-y divide-border/60 overflow-y-auto p-0">
                  {candidates.map((candidate) => (
                    <li key={candidate.id}>
                      <button
                        type="button"
                        onClick={() => selectDestination(candidate.id)}
                        className="flex w-full flex-col gap-1.5 py-2.5 text-left transition-colors outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span dir="auto" className="text-sm font-medium text-foreground">
                            {candidate.title}
                          </span>
                          <StatusPill status={candidate.status} />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground tabular-nums">
                          <span>{candidate.category}</span>
                          <span aria-hidden="true" className="text-border">
                            ·
                          </span>
                          <span>
                            {formatNumber(
                              candidate.kind === "bug"
                                ? candidate.affectedCount
                                : candidate.netScore,
                            )}{" "}
                            {candidate.kind === "bug"
                              ? t("community.detail.affected")
                              : t("community.detail.votes")}
                          </span>
                          <span aria-hidden="true" className="text-border">
                            ·
                          </span>
                          <span>
                            {t("community.feedback.commentsCount", {
                              count: candidate.commentCount,
                            })}
                          </span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : (
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
              {sourceSummary}

              <Separator />

              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                    {t("community.merge.destinationLabel")}
                  </span>
                  {preview && preview.eligible ? (
                    <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                      <span dir="auto" className="min-w-0 break-words">
                        {preview.destination.title}
                      </span>
                      <KindBadge kind={preview.destination.kind} />
                      <StatusPill status={preview.destination.status} />
                    </div>
                  ) : null}
                </div>
                <IconButton
                  size="icon-xs"
                  disabled={busy}
                  label={t("community.merge.changeDestination")}
                  onClick={clearDestination}
                >
                  <ArrowLeft />
                </IconButton>
              </div>

              {preview === undefined ? (
                <div
                  role="status"
                  className="flex items-center gap-2 py-3 text-xs text-muted-foreground"
                >
                  <Spinner />
                  <span>{t("community.state.loading")}</span>
                </div>
              ) : !preview.eligible ? (
                <Alert variant="destructive">
                  <AlertCircle aria-hidden="true" />
                  <AlertDescription>{mapCommunityAuthError(preview.code)}</AlertDescription>
                </Alert>
              ) : (
                <>
                  <p className="m-0 text-xs text-muted-foreground">
                    {t("community.merge.destinationStatusPreserved", {
                      status: t(`community.feedback.status.${preview.destination.status}`),
                    })}
                  </p>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                      {t("community.merge.affectedHeading")}
                    </span>
                    <ul className="m-0 list-none divide-y divide-border/50 p-0 text-xs text-foreground tabular-nums">
                      <li className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                        <span>
                          {isBug
                            ? t("community.merge.affectedSummary", {
                                count: preview.counts.sourceVotes,
                                total: preview.counts.resultingAffectedCount,
                              })
                            : t("community.merge.votesSummary", {
                                count: preview.counts.sourceVotes,
                                net: preview.counts.resultingNetScore,
                              })}
                        </span>
                        {preview.counts.conflictingVotes > 0 && (
                          <span className="text-muted-foreground">
                            {t("community.merge.voteConflictsNote", {
                              count: preview.counts.conflictingVotes,
                            })}
                          </span>
                        )}
                      </li>
                      <li className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                        <span>
                          {t("community.merge.commentsSummary", {
                            count: preview.counts.sourceComments,
                          })}
                        </span>
                        {preview.counts.sourceHiddenComments > 0 && (
                          <span className="text-muted-foreground">
                            {t("community.merge.hiddenCommentsNote", {
                              count: preview.counts.sourceHiddenComments,
                            })}
                          </span>
                        )}
                      </li>
                      {preview.counts.sourceAttachments > 0 && (
                        <li className="py-2">
                          {t("community.merge.attachmentsSummary", {
                            count: preview.counts.sourceAttachments,
                          })}
                        </li>
                      )}
                      <li className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                        <span>
                          {t("community.merge.followersSummary", {
                            count: preview.counts.sourceFollowers,
                            total: preview.counts.resultingFollowers,
                          })}
                        </span>
                        {preview.counts.optedOutFollowers > 0 && (
                          <span className="text-muted-foreground">
                            {t("community.merge.followersOptOutNote", {
                              count: preview.counts.optedOutFollowers,
                            })}
                          </span>
                        )}
                      </li>
                      {preview.counts.chainedDuplicates > 0 && (
                        <li className="py-2">
                          {t("community.merge.chainsSummary", {
                            count: preview.counts.chainedDuplicates,
                          })}
                        </li>
                      )}
                    </ul>
                  </div>

                  {errorMessage && (
                    <Alert variant="destructive">
                      <AlertCircle aria-hidden="true" />
                      <AlertDescription>{errorMessage}</AlertDescription>
                      {staleConflict && (
                        <AlertAction className="top-1/2 -translate-y-1/2">
                          <IconButton
                            label={t("community.manage.reloadBoard")}
                            onClick={() => {
                              setErrorMessage(null);
                              setStaleConflict(false);
                              setRequestId(createMergeRequestId());
                            }}
                          >
                            <RefreshCw />
                          </IconButton>
                        </AlertAction>
                      )}
                    </Alert>
                  )}

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="community-merge-reason"
                      className="text-xs font-medium text-foreground"
                    >
                      {t("community.merge.reasonLabel")}
                    </label>
                    <Textarea
                      id="community-merge-reason"
                      rows={2}
                      maxLength={COMMUNITY_MODERATION_LIMITS.reasonMax}
                      placeholder={t("community.merge.reasonPlaceholder")}
                      value={reason}
                      onChange={(event) => {
                        setReason(event.target.value);
                        setErrorMessage(null);
                      }}
                      disabled={busy}
                    />
                  </div>
                </>
              )}
            </div>

            <DialogFooter className="mx-0 mb-0 shrink-0 px-4 py-3">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  reset();
                  onOpenChange(false);
                }}
              >
                {t("common.action.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="default"
                disabled={busy || !preview || !preview.eligible || reasonInvalid}
              >
                {busy && <Spinner />}
                <span>{busy ? t("community.merge.merging") : t("community.merge.confirm")}</span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

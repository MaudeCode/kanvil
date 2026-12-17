import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "convex/react";
import { AlertCircle, ArrowUpRight, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertDescription } from "@kanvil/ui/alert";
import { Button } from "@kanvil/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Spinner } from "@kanvil/ui/spinner";
import { Textarea } from "@kanvil/ui/textarea";
import { api } from "../../convex/_generated/api";
import type { FeedbackItem, FeedbackKind } from "../../convex/exampleContent.ts";
import {
  COMMUNITY_ATTACHMENT_LIMITS,
  COMMUNITY_INPUT_LIMITS,
  COMMUNITY_QUERY_LIMITS,
  effectiveBoardCategories,
} from "../../convex/policy.ts";
import {
  extractReadyAttachmentBindings,
  revokeAttachmentPreviewUrls,
  type StagedAttachmentDraft,
} from "../lib/attachments.ts";
import { formatCommunityError } from "../lib/auth-client.ts";
import { feedbackKinds, itemPath, normalizeCategoryKey } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";
import { useCommunityAttachmentUploader } from "../lib/use-attachment-uploader.ts";
import { ScreenshotUploader } from "./screenshot-uploader.tsx";
import { KindBadge, kindStyles, StatusPill } from "./status-badge.tsx";

function createSubmissionRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function resolveDefaultCategory(
  categories: readonly string[],
  preferred: string | null | undefined,
): string {
  if (preferred) {
    const key = normalizeCategoryKey(preferred);
    const matched = categories.find((candidate) => normalizeCategoryKey(candidate) === key);
    if (matched) return matched;
  }
  return categories[0] ?? "General";
}

export function SubmitRequestDialog({
  open,
  onOpenChange,
  boardId,
  boardSlug,
  boardCategories,
  defaultKind,
  defaultCategory,
  onSubmitted,
  onNavigate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  boardId: string;
  boardSlug: string;
  boardCategories?: readonly string[] | undefined;
  defaultKind?: FeedbackKind | null | undefined;
  defaultCategory?: string | null | undefined;
  onSubmitted: (item: FeedbackItem) => void;
  onNavigate: (href: string) => void;
}) {
  const categories = effectiveBoardCategories(boardCategories);
  const submitFeedback = useMutation(api.portal.submitFeedback);
  const attachmentUploader = useCommunityAttachmentUploader();

  const [title, setTitle] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [summary, setSummary] = useState("");
  const [attachments, setAttachments] = useState<readonly StagedAttachmentDraft[]>([]);
  const attachmentsRef = useRef<readonly StagedAttachmentDraft[]>(attachments);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(() => {
    return () => {
      revokeAttachmentPreviewUrls(attachmentsRef.current);
    };
  }, []);
  const [kind, setKind] = useState<FeedbackKind>(defaultKind ?? "feature");
  const [category, setCategory] = useState<string>(() =>
    resolveDefaultCategory(categories, defaultCategory),
  );
  const [requestId, setRequestId] = useState<string>(() => createSubmissionRequestId());
  const [dismissedSuggestions, setDismissedSuggestions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(open);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setKind(defaultKind ?? "feature");
      setCategory(resolveDefaultCategory(categories, defaultCategory));
      setError(null);
    }
  }

  const selectedCategory = categories.includes(category)
    ? category
    : resolveDefaultCategory(categories, defaultCategory);

  const trimmedTitle = title.trim();

  useEffect(() => {
    if (!open || trimmedTitle.length < COMMUNITY_INPUT_LIMITS.feedbackTitleMin) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedTitle);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, trimmedTitle]);

  const activeQuery =
    open &&
    !dismissedSuggestions &&
    trimmedTitle.length >= COMMUNITY_INPUT_LIMITS.feedbackTitleMin &&
    debouncedQuery.length >= COMMUNITY_INPUT_LIMITS.feedbackTitleMin
      ? debouncedQuery
      : "";

  const suggestions = useQuery(
    api.portal.suggestSimilar,
    activeQuery.length > 0
      ? {
          boardSlug,
          query: activeQuery,
          limit: COMMUNITY_QUERY_LIMITS.defaultSimilarLimit,
        }
      : "skip",
  );

  function resetDraft() {
    revokeAttachmentPreviewUrls(attachments);
    setTitle("");
    setDebouncedQuery("");
    setSummary("");
    setAttachments([]);
    setKind(defaultKind ?? "feature");
    setCategory(resolveDefaultCategory(categories, defaultCategory));
    setRequestId(createSubmissionRequestId());
    setDismissedSuggestions(false);
    setError(null);
  }

  function handleFieldChange() {
    setRequestId(createSubmissionRequestId());
    setError(null);
  }

  const uploadsInProgress = attachments.some(
    (entry) => entry.status === "uploading" || entry.status === "processing",
  );
  const hasUploadErrors = attachments.some((entry) => entry.status === "error");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    if (uploadsInProgress) {
      setError(t("community.attachments.waitForUploads"));
      return;
    }
    if (hasUploadErrors) {
      setError(t("community.attachments.resolveErrors"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const readyAttachments = extractReadyAttachmentBindings(attachments);
      const created = await submitFeedback({
        boardId,
        title,
        summary,
        kind,
        category: selectedCategory,
        requestId,
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      });
      resetDraft();
      onOpenChange(false);
      onSubmitted(created);
    } catch (err) {
      // Keep requestId intact so retrying the same submission deduplicates safely on the server.
      setError(formatCommunityError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (submitting) return;
        if (nextOpen) {
          setKind(defaultKind ?? "feature");
          setCategory(resolveDefaultCategory(categories, defaultCategory));
          setError(null);
        } else {
          setError(null);
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("community.submit.heading")}</DialogTitle>
        </DialogHeader>

        {error && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="community-submit-title" className="text-xs font-medium text-foreground">
              {t("community.submit.titleLabel")}
            </label>
            <Input
              id="community-submit-title"
              name="title"
              type="text"
              required
              minLength={COMMUNITY_INPUT_LIMITS.feedbackTitleMin}
              maxLength={COMMUNITY_INPUT_LIMITS.feedbackTitleMax}
              placeholder={t("community.submit.titlePlaceholder")}
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
                setDismissedSuggestions(false);
                handleFieldChange();
              }}
              disabled={submitting}
            />
          </div>

          {suggestions && suggestions.length > 0 && (
            <section
              aria-label={t("community.submit.similarHeading")}
              className="flex flex-col gap-2 border-y border-border/60 py-2.5 animate-in fade-in-0"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="m-0 text-[10.5px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                  {t("community.submit.similarHeading")}
                </h3>
                <IconButton
                  size="icon-xs"
                  label={t("community.submit.dismissSimilar")}
                  onClick={() => setDismissedSuggestions(true)}
                >
                  <X />
                </IconButton>
              </div>
              <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
                {suggestions.map((match) => {
                  const href = itemPath(boardSlug, match.slug);
                  return (
                    <li key={match.id} className="py-1.5 first:pt-0 last:pb-0">
                      <a
                        href={href}
                        onClick={(event) => {
                          if (isPlainLeftClick(event)) {
                            event.preventDefault();
                            onOpenChange(false);
                            onNavigate(href);
                          }
                        }}
                        className="group flex flex-col gap-1 rounded-md py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span
                            dir="auto"
                            className="min-w-0 text-[13px] leading-snug font-medium text-foreground transition-colors group-hover:text-primary"
                          >
                            {match.title}
                          </span>
                          <ArrowUpRight
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-primary"
                            aria-hidden="true"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                          <KindBadge kind={match.kind} />
                          <StatusPill status={match.status} />
                          <span>{match.category}</span>
                        </div>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              {t("community.submit.kindLabel")}
            </span>
            <div
              role="group"
              aria-label={t("community.submit.kindLabel")}
              className="flex flex-wrap gap-1"
            >
              {feedbackKinds.map((candidate) => {
                const { icon: Icon, tone } = kindStyles[candidate];
                const active = kind === candidate;
                return (
                  <Button
                    key={candidate}
                    type="button"
                    size="xs"
                    variant={active ? "secondary" : "ghost"}
                    aria-pressed={active}
                    disabled={submitting}
                    onClick={() => {
                      setKind(candidate);
                      handleFieldChange();
                    }}
                  >
                    <Icon className={`size-3 ${tone}`} aria-hidden="true" />
                    <span>{t(`community.feedback.kind.${candidate}`)}</span>
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="community-submit-category"
              className="text-xs font-medium text-foreground"
            >
              {t("community.submit.categoryLabel")}
            </label>
            <select
              id="community-submit-category"
              name="category"
              value={selectedCategory}
              onChange={(event) => {
                setCategory(event.target.value);
                handleFieldChange();
              }}
              disabled={submitting}
              className="flex h-8 w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm text-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20 disabled:opacity-50"
            >
              {categories.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="community-submit-description"
              className="text-xs font-medium text-foreground"
            >
              {t("community.submit.descriptionLabel")}
            </label>
            <Textarea
              id="community-submit-description"
              name="description"
              required
              rows={4}
              maxLength={COMMUNITY_INPUT_LIMITS.feedbackSummaryMax}
              placeholder={t("community.submit.descriptionPlaceholder")}
              value={summary}
              onChange={(event) => {
                setSummary(event.target.value);
                handleFieldChange();
              }}
              disabled={submitting}
            />
          </div>

          <ScreenshotUploader
            boardId={boardId}
            targetKind="submission"
            items={attachments}
            setItems={setAttachments}
            uploader={attachmentUploader}
            disabled={submitting}
            maxCount={COMMUNITY_ATTACHMENT_LIMITS.maxAttachmentsPerSubmission}
            onMutated={handleFieldChange}
          />

          <DialogFooter className="py-3">
            <Button
              type="submit"
              variant="default"
              disabled={submitting || uploadsInProgress || hasUploadErrors}
              className="w-full sm:w-auto"
            >
              {submitting && <Spinner />}
              <span>
                {submitting ? t("community.submit.submitting") : t("community.submit.submit")}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

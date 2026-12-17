import { useState, type FormEvent } from "react";
import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Button } from "@kanvil/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@kanvil/ui/dialog";
import { IconButton } from "@kanvil/ui/icon-button";
import { Spinner } from "@kanvil/ui/spinner";
import { Textarea } from "@kanvil/ui/textarea";
import {
  reportReasonCategories,
  type ModerationTargetKind,
  type ReportReasonCategory,
} from "../../convex/exampleContent.ts";
import { COMMUNITY_MODERATION_LIMITS } from "../../convex/policy.ts";
import { extractCommunityError, formatCommunityError } from "../lib/auth-client.ts";

export interface ReportTarget {
  readonly boardId: string;
  readonly targetKind: ModerationTargetKind;
  readonly targetId: string;
  readonly label: string;
}

export function ReportAbuseDialog({
  target,
  onOpenChange,
  onSubmitReport,
}: {
  target: ReportTarget | null;
  onOpenChange: (open: boolean) => void;
  onSubmitReport: (input: {
    boardId: string;
    targetKind: ModerationTargetKind;
    targetId: string;
    reasonCategory: ReportReasonCategory;
    reason: string;
  }) => Promise<{ status: "submitted" | "duplicate_suppressed"; suppressed: boolean }>;
}) {
  const [reasonCategory, setReasonCategory] = useState<ReportReasonCategory>("spam");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [resultStatus, setResultStatus] = useState<"submitted" | "duplicate_suppressed" | null>(
    null,
  );

  const reset = () => {
    setReasonCategory("spam");
    setReason("");
    setErrorMessage(null);
    setResultStatus(null);
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || busy || reason.trim().length < COMMUNITY_MODERATION_LIMITS.reasonMin) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await onSubmitReport({
        boardId: target.boardId,
        targetKind: target.targetKind,
        targetId: target.targetId,
        reasonCategory,
        reason,
      });
      setResultStatus(res.status);
    } catch (error) {
      setErrorMessage(formatCommunityError(error, "moderation"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (busy) return;
        if (!nextOpen) reset();
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("community.moderation.reportHeading")}</DialogTitle>
          {target && (
            <DialogDescription dir="auto" className="truncate">
              {target.label}
            </DialogDescription>
          )}
        </DialogHeader>

        {resultStatus ? (
          <div className="flex flex-col gap-3 py-2">
            <div role="status" className="flex items-center gap-2 text-sm text-foreground">
              <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {resultStatus === "duplicate_suppressed"
                  ? t("community.moderation.reportDuplicate")
                  : t("community.moderation.reportSubmitted")}
              </span>
            </div>
          </div>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3.5">
            {errorMessage && (
              <Alert variant="destructive">
                <AlertCircle aria-hidden="true" />
                <AlertDescription>{errorMessage}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t("community.moderation.reportCategoryLabel")}
              </span>
              <div
                role="group"
                aria-label={t("community.moderation.reportCategoryLabel")}
                className="flex flex-wrap gap-1"
              >
                {reportReasonCategories.map((category) => (
                  <Button
                    key={category}
                    type="button"
                    size="xs"
                    variant={reasonCategory === category ? "secondary" : "ghost"}
                    aria-pressed={reasonCategory === category}
                    disabled={busy}
                    onClick={() => setReasonCategory(category)}
                  >
                    {t(`community.moderation.reportCategories.${category}`)}
                  </Button>
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="community-report-reason"
                className="text-xs font-medium text-foreground"
              >
                {t("community.moderation.reportDetailsLabel")}
              </label>
              <Textarea
                id="community-report-reason"
                required
                rows={3}
                minLength={COMMUNITY_MODERATION_LIMITS.reasonMin}
                maxLength={COMMUNITY_MODERATION_LIMITS.reasonMax}
                placeholder={t("community.moderation.reportDetailsPlaceholder")}
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value);
                  setErrorMessage(null);
                }}
                disabled={busy}
              />
            </div>
            <DialogFooter className="py-2">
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
                variant="destructive"
                disabled={busy || reason.trim().length < COMMUNITY_MODERATION_LIMITS.reasonMin}
              >
                {busy && <Spinner />}
                <span>
                  {busy
                    ? t("community.moderation.reporting")
                    : t("community.moderation.reportSubmit")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface ModerationActionRequest {
  readonly title: string;
  readonly targetSummary: string;
  readonly destructive?: boolean;
  readonly onConfirm: (reason: string) => Promise<void>;
  readonly onReloadLatest?: () => void;
}

export function ModerationReasonDialog({
  request,
  onOpenChange,
}: {
  request: ModerationActionRequest | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState(false);

  const reset = () => {
    setReason("");
    setErrorMessage(null);
    setVersionConflict(false);
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || busy || reason.trim().length < COMMUNITY_MODERATION_LIMITS.reasonMin) return;
    setBusy(true);
    setErrorMessage(null);
    setVersionConflict(false);
    try {
      await request.onConfirm(reason);
      reset();
      onOpenChange(false);
    } catch (error) {
      const extracted = extractCommunityError(error);
      setVersionConflict(extracted.code.trim().toLowerCase() === "version_conflict");
      setErrorMessage(formatCommunityError(error, "moderation"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(nextOpen) => {
        if (busy) return;
        if (!nextOpen) reset();
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{request?.title ?? t("community.moderation.reasonLabel")}</DialogTitle>
          {request && (
            <DialogDescription dir="auto" className="truncate">
              {request.targetSummary}
            </DialogDescription>
          )}
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3.5">
          {errorMessage && (
            <Alert variant="destructive">
              <AlertCircle aria-hidden="true" />
              <AlertDescription>{errorMessage}</AlertDescription>
              {versionConflict && request?.onReloadLatest && (
                <AlertAction className="top-1/2 -translate-y-1/2">
                  <IconButton
                    label={t("community.manage.reloadBoard")}
                    onClick={() => {
                      request.onReloadLatest?.();
                      setErrorMessage(null);
                      setVersionConflict(false);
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
              htmlFor="community-moderation-reason"
              className="text-xs font-medium text-foreground"
            >
              {t("community.moderation.reasonLabel")}
            </label>
            <Textarea
              id="community-moderation-reason"
              required
              rows={3}
              minLength={COMMUNITY_MODERATION_LIMITS.reasonMin}
              maxLength={COMMUNITY_MODERATION_LIMITS.reasonMax}
              placeholder={t("community.moderation.reasonPlaceholder")}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setErrorMessage(null);
                setVersionConflict(false);
              }}
              disabled={busy}
            />
          </div>
          <DialogFooter className="py-2">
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
              variant={request?.destructive ? "destructive" : "default"}
              disabled={busy || reason.trim().length < COMMUNITY_MODERATION_LIMITS.reasonMin}
            >
              {busy && <Spinner />}
              <span>
                {busy ? t("community.moderation.applying") : t("community.moderation.applyAction")}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

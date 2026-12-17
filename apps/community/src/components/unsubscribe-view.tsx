import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { AlertCircle, ArrowLeft, Check, LogIn } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertAction, AlertDescription } from "@kanvil/ui/alert";
import { Button } from "@kanvil/ui/button";
import { IconButton } from "@kanvil/ui/icon-button";
import { Spinner } from "@kanvil/ui/spinner";
import { api } from "../../convex/_generated/api";
import { formatCommunityError } from "../lib/auth-client.ts";
import { itemPath } from "../lib/filters.ts";
import { isPlainLeftClick } from "../lib/navigation.ts";

export function UnsubscribeView({
  token,
  canSignIn,
  onOpenSignIn,
  onNavigate,
}: {
  token: string;
  canSignIn: boolean;
  onOpenSignIn: () => void;
  onNavigate: (path: string) => void;
}) {
  const trimmedToken = token.trim();
  const inspection = useQuery(
    api.notifications.inspectUnsubscribeToken,
    trimmedToken ? { token: trimmedToken } : "skip",
  );
  const redeemToken = useMutation(api.notifications.redeemUnsubscribeToken);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [redeemed, setRedeemed] = useState<{
    scope: "request" | "all_activity";
    boardSlug?: string;
    itemSlug?: string;
    itemTitle?: string;
  } | null>(null);

  const handleConfirm = async () => {
    if (!trimmedToken || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await redeemToken({ token: trimmedToken });
      setRedeemed({
        scope: result.scope,
        ...(result.boardSlug ? { boardSlug: result.boardSlug } : {}),
        ...(result.itemSlug ? { itemSlug: result.itemSlug } : {}),
        ...(result.itemTitle ? { itemTitle: result.itemTitle } : {}),
      });
    } catch (error) {
      setSubmitError(formatCommunityError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const inspectedWithScope =
    inspection && (inspection.status === "valid" || inspection.status === "already_used")
      ? inspection
      : null;

  const targetHref =
    redeemed?.boardSlug && redeemed?.itemSlug
      ? itemPath(redeemed.boardSlug, redeemed.itemSlug)
      : inspectedWithScope?.boardSlug && inspectedWithScope?.itemSlug
        ? itemPath(inspectedWithScope.boardSlug, inspectedWithScope.itemSlug)
        : null;

  return (
    <section className="flex max-w-lg flex-1 flex-col gap-5 animate-in fade-in-0">
      <a
        href="/"
        onClick={(event) => {
          if (isPlainLeftClick(event)) {
            event.preventDefault();
            onNavigate("/");
          }
        }}
        className="inline-flex w-fit items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        <span>{t("community.directory.backToDirectory")}</span>
      </a>

      <h1 className="text-2xl font-semibold tracking-[-0.025em] sm:text-[28px]">
        {t("community.notifications.unsubscribeHeading")}
      </h1>

      {!trimmedToken ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>
            {t("community.notifications.error.unsubscribeInvalid")}
          </AlertDescription>
        </Alert>
      ) : inspection === undefined ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-2.5 py-2 text-sm text-muted-foreground"
        >
          <Spinner />
          <span>{t("community.state.loading")}</span>
        </div>
      ) : inspection.status === "invalid" ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>
            {t("community.notifications.error.unsubscribeInvalid")}
          </AlertDescription>
        </Alert>
      ) : inspection.status === "expired" ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertDescription>
            {t("community.notifications.error.unsubscribeExpired")}
          </AlertDescription>
          {canSignIn && (
            <AlertAction className="top-1/2 -translate-y-1/2">
              <IconButton label={t("community.auth.signIn")} onClick={onOpenSignIn}>
                <LogIn />
              </IconButton>
            </AlertAction>
          )}
        </Alert>
      ) : redeemed || inspection.status === "already_used" ? (
        <div className="flex flex-col gap-4 border-t border-border/60 pt-5">
          <div
            role="status"
            className="flex items-center gap-2 text-sm font-medium text-foreground"
          >
            <Check className="size-4 text-primary" aria-hidden="true" />
            <span>
              {(redeemed?.scope ?? inspection.scope) === "all_activity"
                ? t("community.notifications.unsubscribedAll")
                : t("community.notifications.unsubscribedRequest")}
            </span>
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            {t("community.notifications.unsubscribeScopeNote")}
          </p>
          {targetHref && (
            <a
              href={targetHref}
              onClick={(event) => {
                if (isPlainLeftClick(event)) {
                  event.preventDefault();
                  onNavigate(targetHref);
                }
              }}
              className="w-fit rounded-sm text-xs font-medium text-primary transition-colors outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {redeemed?.itemTitle ?? inspection.itemTitle ?? t("community.detail.back")}
            </a>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4 border-t border-border/60 pt-5">
          {submitError && (
            <Alert variant="destructive">
              <AlertCircle aria-hidden="true" />
              <AlertDescription>{submitError}</AlertDescription>
            </Alert>
          )}
          <p dir="auto" className="m-0 text-sm text-foreground">
            {inspection.scope === "all_activity"
              ? t("community.notifications.unsubscribeConfirmAll")
              : inspection.itemTitle
                ? t("community.notifications.unsubscribeConfirmRequest", {
                    title: inspection.itemTitle,
                  })
                : t("community.notifications.unsubscribeConfirmRequestFallback")}
          </p>
          <p className="m-0 text-xs text-muted-foreground">
            {t("community.notifications.unsubscribeScopeNote")}
          </p>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting && <Spinner />}
              <span>
                {submitting
                  ? t("community.notifications.unsubscribing")
                  : t("community.notifications.unsubscribeSubmit")}
              </span>
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

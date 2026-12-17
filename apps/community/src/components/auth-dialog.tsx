import { useState, type FormEvent } from "react";
import { AlertCircle, Bell, Check, Link2, LogIn, LogOut, Mail, Shield, User } from "lucide-react";
import { signInMethodLabels } from "@kanvil/contracts";
import { t } from "@kanvil/contracts/i18n";
import { Alert, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@kanvil/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@kanvil/ui/dropdown-menu";
import { IconButton } from "@kanvil/ui/icon-button";
import { Input } from "@kanvil/ui/input";
import { Separator } from "@kanvil/ui/separator";
import { Spinner } from "@kanvil/ui/spinner";
import type { CommunityAuthMethods, CommunitySocialProviderId } from "../../convex/authEnv.ts";
import type { PublicParticipant } from "../../convex/participantsHelpers.ts";
import {
  currentSafeReturnPath,
  extractAuthErrorCode,
  extractOtpChallenge,
  mapCommunityAuthError,
  type CommunityAuthClient,
} from "../lib/auth-client.ts";

export interface ViewerAccess {
  suspended: boolean;
  suspendedBoardIds?: readonly string[];
  isOwner: boolean;
  maintainerBoardIds: readonly string[];
  hasOwner: boolean;
  canClaimBootstrap: boolean;
}

export interface AuthenticatedViewer {
  authenticated: true;
  participant: PublicParticipant;
  email: string;
  emailCodeEnabled: boolean;
  linkedProviders: readonly { providerId: CommunitySocialProviderId; linkedAt: number }[];
  access?: ViewerAccess;
}

export type PortalViewer = { authenticated: false; participant: null } | AuthenticatedViewer;

function providerName(id: CommunitySocialProviderId): string {
  return signInMethodLabels[id] ?? id;
}

function ParticipantAvatar({ participant }: { participant: PublicParticipant }) {
  const initial = Array.from(participant.displayName.trim())[0]?.toUpperCase() ?? "M";
  if (participant.avatarUrl) {
    return (
      <img
        src={participant.avatarUrl}
        alt=""
        aria-hidden="true"
        className="size-5 rounded-full object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-5 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary"
    >
      {initial}
    </span>
  );
}

export function AuthHeaderControls({
  methods,
  viewer,
  onOpenSignIn,
  onOpenAccount,
  onOpenFollowing,
  onOpenManage,
  onSignOut,
  signingOut,
}: {
  methods: CommunityAuthMethods | undefined;
  viewer: PortalViewer | undefined;
  onOpenSignIn: () => void;
  onOpenAccount: () => void;
  onOpenFollowing?: () => void;
  onOpenManage?: () => void;
  onSignOut: () => void;
  signingOut: boolean;
}) {
  if (viewer?.authenticated) {
    const access = viewer.access;
    const showManage =
      Boolean(onOpenManage) &&
      Boolean(
        access &&
        !access.suspended &&
        (access.isOwner || access.maintainerBoardIds.length > 0 || access.canClaimBootstrap),
      );
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <IconButton label={t("community.auth.accountMenu")}>
              <ParticipantAvatar participant={viewer.participant} />
            </IconButton>
          }
        />
        <DropdownMenuContent align="end" className="w-52">
          <div className="flex items-center justify-between gap-2 px-2 py-1">
            <p dir="auto" className="m-0 truncate text-xs leading-snug font-medium text-foreground">
              {viewer.participant.displayName}
            </p>
            {access?.suspended && (
              <Badge variant="destructive">{t("community.manage.suspendedBadge")}</Badge>
            )}
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onOpenAccount} className="gap-2">
            <User className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t("community.auth.accountSettings")}</span>
          </DropdownMenuItem>
          {onOpenFollowing && !access?.suspended && (
            <DropdownMenuItem onClick={onOpenFollowing} className="gap-2">
              <Bell className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>{t("community.notifications.menuItem")}</span>
            </DropdownMenuItem>
          )}
          {showManage && onOpenManage && (
            <DropdownMenuItem onClick={onOpenManage} className="gap-2">
              <Shield className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>{t("community.manage.menuItem")}</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={signingOut} onClick={onSignOut} className="gap-2">
            <LogOut className="size-4 text-muted-foreground" aria-hidden="true" />
            <span>{t("community.auth.signOut")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  const hasAnyMethod = Boolean(methods && (methods.providers.length > 0 || methods.emailCode));
  if (!hasAnyMethod) return null;

  return (
    <IconButton label={t("community.auth.signIn")} onClick={onOpenSignIn}>
      <LogIn />
    </IconButton>
  );
}

export function AuthDialog({
  open,
  onOpenChange,
  methods,
  authClient,
  initialError,
  onClearInitialError,
  onSignedIn,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  methods: CommunityAuthMethods;
  authClient: CommunityAuthClient;
  initialError: string | null;
  onClearInitialError: () => void;
  onSignedIn: () => void;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [step, setStep] = useState<"email" | "code">("email");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? (initialError ? mapCommunityAuthError(initialError) : null);

  function resetDialogState() {
    setCode("");
    setChallenge(null);
    setStep("email");
    setPendingAction(null);
    setLocalError(null);
  }

  async function startSocial(provider: CommunitySocialProviderId) {
    setPendingAction(provider);
    setLocalError(null);
    onClearInitialError();
    const returnPath = currentSafeReturnPath();
    try {
      const result = await authClient.signIn.social({
        provider,
        callbackURL: returnPath,
        errorCallbackURL: returnPath,
        disableRedirect: true,
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        setPendingAction(null);
        return;
      }
      if (result.data && "url" in result.data && typeof result.data.url === "string") {
        window.location.assign(result.data.url);
        return;
      }
      setPendingAction(null);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
      setPendingAction(null);
    }
  }

  async function handleSendCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setPendingAction("send-code");
    setLocalError(null);
    onClearInitialError();
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({
        email: trimmed,
        type: "sign-in",
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        return;
      }
      const nextChallenge = extractOtpChallenge(result.data);
      if (!nextChallenge) {
        setLocalError(mapCommunityAuthError("provider_failed"));
        return;
      }
      setEmail(trimmed);
      setChallenge(nextChallenge);
      setCode("");
      setStep("code");
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPendingAction(null);
    }
  }

  async function handleVerifyCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const otp = code.trim();
    if (!otp) return;
    if (!challenge) {
      setLocalError(mapCommunityAuthError("otp_expired"));
      return;
    }
    setPendingAction("verify-code");
    setLocalError(null);
    onClearInitialError();
    try {
      const result = await authClient.signIn.emailOtp({
        email: email.trim(),
        otp,
        challenge,
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        return;
      }
      resetDialogState();
      onSignedIn();
      onOpenChange(false);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPendingAction(null);
    }
  }

  async function handleResend() {
    setPendingAction("send-code");
    setLocalError(null);
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({
        email: email.trim(),
        type: "sign-in",
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        return;
      }
      const nextChallenge = extractOtpChallenge(result.data);
      if (!nextChallenge) {
        setLocalError(mapCommunityAuthError("provider_failed"));
        return;
      }
      setChallenge(nextChallenge);
      setCode("");
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setLocalError(null);
          onClearInitialError();
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("community.auth.signIn")}</DialogTitle>
        </DialogHeader>

        {displayedError && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{displayedError}</AlertDescription>
          </Alert>
        )}

        {methods.providers.length > 0 && (
          <div className="flex flex-col gap-2">
            {methods.providers.map((provider) => {
              const busy = pendingAction === provider.id;
              return (
                <Button
                  key={provider.id}
                  type="button"
                  variant="outline"
                  disabled={pendingAction !== null}
                  onClick={() => void startSocial(provider.id)}
                  className="w-full justify-center"
                >
                  {busy && <Spinner />}
                  <span>
                    {t("community.auth.continueWith", { provider: providerName(provider.id) })}
                  </span>
                </Button>
              );
            })}
          </div>
        )}

        {methods.providers.length > 0 && methods.emailCode && (
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <Separator className="flex-1" />
            <span>{t("shell.auth.or")}</span>
            <Separator className="flex-1" />
          </div>
        )}

        {methods.emailCode && step === "email" && (
          <form onSubmit={(event) => void handleSendCode(event)} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="community-auth-email" className="text-xs font-medium text-foreground">
                {t("community.auth.emailLabel")}
              </label>
              <Input
                id="community-auth-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                placeholder={t("community.auth.emailPlaceholder")}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                disabled={pendingAction !== null}
              />
            </div>
            <DialogFooter className="py-3">
              <Button
                type="submit"
                variant="default"
                disabled={pendingAction !== null}
                className="w-full sm:w-auto"
              >
                {pendingAction === "send-code" && <Spinner />}
                <span>
                  {pendingAction === "send-code"
                    ? t("community.auth.sendingCode")
                    : t("community.auth.sendCode")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}

        {methods.emailCode && step === "code" && (
          <form onSubmit={(event) => void handleVerifyCode(event)} className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">
              {t("community.auth.codeSent", { email })}
            </p>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="community-auth-code" className="text-xs font-medium text-foreground">
                {t("community.auth.codeLabel")}
              </label>
              <Input
                id="community-auth-code"
                name="otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                maxLength={6}
                placeholder={t("community.auth.codePlaceholder")}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                disabled={pendingAction !== null}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => {
                  setStep("email");
                  setChallenge(null);
                  setCode("");
                  setLocalError(null);
                }}
              >
                {t("community.auth.changeEmail")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleResend()}
              >
                {t("community.auth.resendCode")}
              </Button>
            </div>
            <DialogFooter className="py-3">
              <Button
                type="submit"
                variant="default"
                disabled={pendingAction !== null}
                className="w-full sm:w-auto"
              >
                {pendingAction === "verify-code" && <Spinner />}
                <span>
                  {pendingAction === "verify-code"
                    ? t("community.auth.verifyingCode")
                    : t("community.auth.verifyCode")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function AccountDialog({
  open,
  onOpenChange,
  viewer,
  methods,
  authClient,
  onUpdateDisplayName,
  onOpenFollowing,
  initialError,
  onClearInitialError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  viewer: AuthenticatedViewer;
  methods: CommunityAuthMethods;
  authClient: CommunityAuthClient;
  onUpdateDisplayName: (displayName: string) => Promise<void>;
  onOpenFollowing?: () => void;
  initialError: string | null;
  onClearInitialError: () => void;
}) {
  const [displayName, setDisplayName] = useState(viewer.participant.displayName);
  const [savingName, setSavingName] = useState(false);
  const [savedName, setSavedName] = useState(false);
  const [linkingProvider, setLinkingProvider] = useState<string | null>(null);
  const [emailLinkStep, setEmailLinkStep] = useState<"idle" | "code">("idle");
  const [emailLinkCode, setEmailLinkCode] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? (initialError ? mapCommunityAuthError(initialError) : null);
  const linkedSet = new Set(viewer.linkedProviders.map((entry) => entry.providerId));

  async function handleSaveDisplayName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingName(true);
    setSavedName(false);
    setLocalError(null);
    onClearInitialError();
    try {
      await onUpdateDisplayName(displayName);
      setSavedName(true);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setSavingName(false);
    }
  }

  async function handleLinkSocial(provider: CommunitySocialProviderId) {
    setLinkingProvider(provider);
    setLocalError(null);
    onClearInitialError();
    const returnPath = currentSafeReturnPath();
    try {
      const result = await authClient.linkSocial({
        provider,
        callbackURL: returnPath,
        errorCallbackURL: returnPath,
        disableRedirect: true,
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        setLinkingProvider(null);
        return;
      }
      if (result.data && "url" in result.data && typeof result.data.url === "string") {
        window.location.assign(result.data.url);
        return;
      }
      setLinkingProvider(null);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
      setLinkingProvider(null);
    }
  }

  async function handleSendEmailLinkCode() {
    setLinkingProvider("email-code");
    setLocalError(null);
    onClearInitialError();
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({
        email: viewer.email,
        type: "email-verification",
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        return;
      }
      setEmailLinkStep("code");
      setEmailLinkCode("");
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setLinkingProvider(null);
    }
  }

  async function handleVerifyEmailLinkCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLinkingProvider("email-code");
    setLocalError(null);
    try {
      const result = await authClient.emailOtp.verifyEmail({
        email: viewer.email,
        otp: emailLinkCode.trim(),
      });
      if (result.error) {
        setLocalError(mapCommunityAuthError(extractAuthErrorCode(result.error)));
        return;
      }
      setEmailLinkStep("idle");
      setEmailLinkCode("");
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setLinkingProvider(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setLocalError(null);
          setSavedName(false);
          onClearInitialError();
        } else {
          setDisplayName(viewer.participant.displayName);
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("community.auth.accountSettings")}</DialogTitle>
        </DialogHeader>

        {displayedError && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{displayedError}</AlertDescription>
          </Alert>
        )}

        <form
          onSubmit={(event) => void handleSaveDisplayName(event)}
          className="flex flex-col gap-3"
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="community-display-name" className="text-xs font-medium text-foreground">
              {t("community.auth.displayNameLabel")}
            </label>
            <Input
              id="community-display-name"
              name="displayName"
              type="text"
              required
              maxLength={60}
              placeholder={t("community.auth.displayNamePlaceholder")}
              value={displayName}
              onChange={(event) => {
                setDisplayName(event.target.value);
                setSavedName(false);
              }}
              disabled={savingName}
            />
            <p className="text-xs text-muted-foreground">{t("community.auth.displayNameHint")}</p>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate">{viewer.email}</span>
            <div className="flex shrink-0 items-center gap-2">
              {savedName && (
                <span role="status" className="inline-flex items-center gap-1 text-primary">
                  <Check className="size-3.5" aria-hidden="true" />
                  {t("community.auth.saved")}
                </span>
              )}
              <Button type="submit" variant="default" size="sm" disabled={savingName}>
                {savingName && <Spinner />}
                <span>
                  {savingName ? t("community.auth.saving") : t("community.auth.saveDisplayName")}
                </span>
              </Button>
            </div>
          </div>
        </form>

        {(methods.providers.length > 0 || methods.emailCode) && (
          <>
            <Separator />
            <section className="flex flex-col gap-2.5">
              <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
                {t("community.auth.connectedMethods")}
              </h2>
              <div className="flex flex-col divide-y divide-border/50">
                {methods.providers.map((provider) => {
                  const connected = linkedSet.has(provider.id);
                  const busy = linkingProvider === provider.id;
                  return (
                    <div
                      key={provider.id}
                      className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                    >
                      <span className="text-sm font-medium text-foreground">
                        {providerName(provider.id)}
                      </span>
                      {connected ? (
                        <Badge variant="secondary">{t("community.auth.linked")}</Badge>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={linkingProvider !== null}
                          onClick={() => void handleLinkSocial(provider.id)}
                        >
                          {busy ? <Spinner /> : <Link2 className="size-3.5" aria-hidden="true" />}
                          <span>
                            {t("community.auth.linkProvider", {
                              provider: providerName(provider.id),
                            })}
                          </span>
                        </Button>
                      )}
                    </div>
                  );
                })}
                {methods.emailCode && (
                  <div className="flex flex-col gap-2.5 py-2.5 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-medium text-foreground">
                        {t("community.auth.emailCodeLabel")}
                      </span>
                      {viewer.emailCodeEnabled ? (
                        <Badge variant="secondary">{t("community.auth.emailCodeEnabled")}</Badge>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={linkingProvider !== null}
                          onClick={() => void handleSendEmailLinkCode()}
                        >
                          {linkingProvider === "email-code" ? (
                            <Spinner />
                          ) : (
                            <Mail className="size-3.5" aria-hidden="true" />
                          )}
                          <span>{t("community.auth.linkEmailCode")}</span>
                        </Button>
                      )}
                    </div>
                    {!viewer.emailCodeEnabled && emailLinkStep === "code" && (
                      <form
                        onSubmit={(event) => void handleVerifyEmailLinkCode(event)}
                        className="flex items-center gap-2"
                      >
                        <Input
                          aria-label={t("community.auth.codeLabel")}
                          name="linkOtp"
                          type="text"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          required
                          maxLength={6}
                          placeholder={t("community.auth.codePlaceholder")}
                          value={emailLinkCode}
                          onChange={(event) => setEmailLinkCode(event.target.value)}
                          disabled={linkingProvider !== null}
                        />
                        <Button
                          type="submit"
                          variant="default"
                          size="sm"
                          disabled={linkingProvider !== null}
                        >
                          {t("community.auth.verifyCode")}
                        </Button>
                      </form>
                    )}
                  </div>
                )}
              </div>
            </section>
          </>
        )}
        {onOpenFollowing && !viewer.access?.suspended && (
          <>
            <Separator />
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">
                {t("community.notifications.preferencesHeading")}
              </span>
              <IconButton
                label={t("community.notifications.manageSubscriptions")}
                onClick={() => {
                  onOpenChange(false);
                  onOpenFollowing();
                }}
              >
                <Bell />
              </IconButton>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

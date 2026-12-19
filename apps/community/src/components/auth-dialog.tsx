import { useState, type FormEvent } from "react";
import { useAuthActions } from "@convex-dev/auth/react";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { useMutation } from "convex/react";
import {
  AlertCircle,
  Bell,
  Check,
  KeyRound,
  Link2,
  LogIn,
  LogOut,
  Mail,
  Pencil,
  Shield,
  Trash2,
  User,
  X,
} from "lucide-react";
import { formatDate, t } from "@kanvil/contracts/i18n";
import { Alert, AlertDescription } from "@kanvil/ui/alert";
import { Badge } from "@kanvil/ui/badge";
import { Button } from "@kanvil/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@kanvil/ui/dialog";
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
import { api } from "../../convex/_generated/api";
import type { CommunityAuthMethods, CommunitySocialProviderId } from "../../convex/authEnv.ts";
import type { PublicParticipant } from "../../convex/participantsHelpers.ts";
import {
  currentSafeReturnPath,
  extractAuthErrorCode,
  isPasskeySupported,
  mapCommunityAuthError,
  savePendingMagicLink,
  savePendingOAuthFlow,
} from "../lib/auth-client.ts";
import { useToast } from "../lib/toast.tsx";

export interface ViewerPasskey {
  id: string;
  name?: string;
  createdAt: number;
}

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
  emailLinkEnabled: boolean;
  linkedProviders: readonly { providerId: CommunitySocialProviderId; linkedAt: number }[];
  passkeys?: readonly ViewerPasskey[];
  access?: ViewerAccess;
}

export type PortalViewer = { authenticated: false; participant: null } | AuthenticatedViewer;

const socialProviderLabels: Record<CommunitySocialProviderId, string> = {
  github: "GitHub",
  google: "Google",
};

function providerName(id: CommunitySocialProviderId): string {
  return socialProviderLabels[id] ?? id;
}

const validTransports: readonly AuthenticatorTransport[] = [
  "ble",
  "hybrid",
  "internal",
  "nfc",
  "usb",
];

function isAuthenticatorTransport(value: string): value is AuthenticatorTransport {
  return validTransports.some((candidate) => candidate === value);
}

function toAuthenticatorTransports(
  transports: readonly string[] | undefined,
): AuthenticatorTransport[] | undefined {
  if (!transports || transports.length === 0) return undefined;
  const filtered = transports.filter(isAuthenticatorTransport);
  return filtered.length > 0 ? filtered : undefined;
}

function toPasskeyRegistrationPayload(response: RegistrationResponseJSON) {
  return {
    id: response.id,
    rawId: response.rawId,
    type: "public-key" as const,
    response: {
      clientDataJSON: response.response.clientDataJSON,
      attestationObject: response.response.attestationObject,
      ...(response.response.transports ? { transports: [...response.response.transports] } : {}),
    },
    clientExtensionResults: {},
  };
}

function toPasskeyAuthenticationPayload(response: AuthenticationResponseJSON) {
  return {
    id: response.id,
    rawId: response.rawId,
    type: "public-key" as const,
    response: {
      clientDataJSON: response.response.clientDataJSON,
      authenticatorData: response.response.authenticatorData,
      signature: response.response.signature,
      ...(response.response.userHandle !== undefined
        ? { userHandle: response.response.userHandle }
        : {}),
    },
    clientExtensionResults: {},
  };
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
  activeRoute,
  onOpenSignIn,
  onOpenAccount,
  onOpenFollowing,
  onOpenManage,
  onPrewarmFollowing,
  onPrewarmManage,
  onSignOut,
  signingOut,
}: {
  methods: CommunityAuthMethods | undefined;
  viewer: PortalViewer | undefined;
  activeRoute?: "following" | "manage" | undefined;
  onOpenSignIn: () => void;
  onOpenAccount: () => void;
  onOpenFollowing?: () => void;
  onOpenManage?: () => void;
  onPrewarmFollowing?: () => void;
  onPrewarmManage?: () => void;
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
    const showFollowing = Boolean(onOpenFollowing && !access?.suspended);
    return (
      <div className="flex items-center gap-0.5">
        {showManage && onOpenManage && (
          <IconButton
            label={t("community.manage.menuItem")}
            onClick={onOpenManage}
            onPointerEnter={onPrewarmManage}
            onFocus={onPrewarmManage}
            className={
              activeRoute === "manage"
                ? "hidden bg-primary/10 text-primary sm:inline-flex"
                : "hidden sm:inline-flex"
            }
          >
            <Shield />
          </IconButton>
        )}
        {showFollowing && onOpenFollowing && (
          <IconButton
            label={t("community.notifications.menuItem")}
            onClick={onOpenFollowing}
            onPointerEnter={onPrewarmFollowing}
            onFocus={onPrewarmFollowing}
            className={
              activeRoute === "following"
                ? "hidden bg-primary/10 text-primary sm:inline-flex"
                : "hidden sm:inline-flex"
            }
          >
            <Bell />
          </IconButton>
        )}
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
              <p
                dir="auto"
                className="m-0 truncate text-xs leading-snug font-medium text-foreground"
              >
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
            {showFollowing && onOpenFollowing && (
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
      </div>
    );
  }

  const hasAnyMethod = Boolean(
    methods && (methods.providers.length > 0 || methods.emailLink || methods.passkey),
  );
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
  initialError,
  onClearInitialError,
  onSignedIn,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  methods: CommunityAuthMethods;
  initialError: string | null;
  onClearInitialError: () => void;
  onSignedIn: () => void;
}) {
  const { setSession } = useAuthActions();
  const startGithub = useMutation(api.auth.startSignInWithGithub);
  const startGoogle = useMutation(api.auth.startSignInWithGoogle);
  const sendMagicLink = useMutation(api.auth.sendEmailMagicLink);
  const startPasskey = useMutation(api.auth.startPasskeySignIn);
  const finishPasskey = useMutation(api.auth.finishPasskeySignIn);

  const [email, setEmail] = useState("");
  const [step, setStep] = useState<"email" | "sent">("email");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? (initialError ? mapCommunityAuthError(initialError) : null);
  const showPasskey = methods.passkey && isPasskeySupported();

  function resetDialogState() {
    setStep("email");
    setPendingAction(null);
    setLocalError(null);
  }

  async function handlePasskeySignIn() {
    setPendingAction("passkey");
    setLocalError(null);
    onClearInitialError();
    try {
      const [{ options }, { startAuthentication }] = await Promise.all([
        startPasskey({}),
        import("@simplewebauthn/browser"),
      ]);
      const assertion = await startAuthentication({
        optionsJSON: {
          challenge: options.challenge,
          timeout: options.timeout,
          rpId: options.rpId,
          allowCredentials: [],
          userVerification: options.userVerification,
        },
      });
      const result = await finishPasskey({
        response: toPasskeyAuthenticationPayload(assertion),
      });
      if (result.status === "error") {
        setLocalError(mapCommunityAuthError(result.userError.error));
        return;
      }
      await setSession(result.tokens);
      resetDialogState();
      onSignedIn();
      onOpenChange(false);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPendingAction(null);
    }
  }

  async function startSocial(provider: CommunitySocialProviderId) {
    setPendingAction(provider);
    setLocalError(null);
    onClearInitialError();
    const returnPath = currentSafeReturnPath();
    const redirectTo = `${window.location.origin}${returnPath}`;
    try {
      const started =
        provider === "github"
          ? await startGithub({ redirectTo })
          : await startGoogle({ redirectTo });
      savePendingOAuthFlow({
        provider,
        mode: "sign-in",
        state: started.state,
        returnPath,
      });
      window.location.assign(started.redirect);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
      setPendingAction(null);
    }
  }

  async function sendLinkForEmail(targetEmail: string) {
    setPendingAction("send-link");
    setLocalError(null);
    onClearInitialError();
    const returnPath = currentSafeReturnPath();
    try {
      const result = await sendMagicLink({ email: targetEmail });
      if (!result.success) {
        setLocalError(
          mapCommunityAuthError(
            result.userError.error,
            "retryAfterMs" in result.userError ? result.userError.retryAfterMs : undefined,
          ),
        );
        return;
      }
      savePendingMagicLink({
        browserBinding: result.browserBinding,
        mode: "sign-in",
        returnPath,
      });
      setEmail(targetEmail);
      setStep("sent");
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPendingAction(null);
    }
  }

  async function handleSendLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    await sendLinkForEmail(trimmed);
  }

  async function handleResend() {
    const trimmed = email.trim();
    if (!trimmed) return;
    await sendLinkForEmail(trimmed);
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
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("community.auth.signInOrCreate")}</DialogTitle>
          {step === "email" && (
            <DialogDescription>{t("community.auth.newAccountHint")}</DialogDescription>
          )}
        </DialogHeader>

        {displayedError && (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{displayedError}</AlertDescription>
          </Alert>
        )}

        {(methods.providers.length > 0 || showPasskey) && (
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
            {showPasskey && (
              <Button
                type="button"
                variant="outline"
                disabled={pendingAction !== null}
                onClick={() => void handlePasskeySignIn()}
                className="w-full justify-center"
              >
                {pendingAction === "passkey" ? (
                  <Spinner />
                ) : (
                  <KeyRound className="size-4" aria-hidden="true" />
                )}
                <span>{t("community.auth.signInWithPasskey")}</span>
              </Button>
            )}
          </div>
        )}

        {(methods.providers.length > 0 || showPasskey) && methods.emailLink && (
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <Separator className="flex-1" />
            <span>{t("shell.auth.or")}</span>
            <Separator className="flex-1" />
          </div>
        )}

        {methods.emailLink && step === "email" && (
          <form onSubmit={(event) => void handleSendLink(event)} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="community-auth-email" className="text-xs font-medium text-foreground">
                {t("community.auth.emailLabel")}
              </label>
              <Input
                id="community-auth-email"
                name="email"
                type="email"
                autoComplete={showPasskey ? "email webauthn" : "email"}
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
                {pendingAction === "send-link" && <Spinner />}
                <span>
                  {pendingAction === "send-link"
                    ? t("community.auth.sendingCode")
                    : t("community.auth.sendLink")}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}

        {methods.emailLink && step === "sent" && (
          <div className="flex flex-col gap-3">
            <p role="status" className="m-0 text-sm text-muted-foreground">
              {t("community.auth.linkSent", { email })}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => {
                  setStep("email");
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
                {pendingAction === "send-link" && <Spinner />}
                <span>{t("community.auth.resendLink")}</span>
              </Button>
            </div>
          </div>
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
  onUpdateDisplayName,
  onOpenFollowing,
  initialError,
  onClearInitialError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  viewer: AuthenticatedViewer;
  methods: CommunityAuthMethods;
  onUpdateDisplayName: (displayName: string) => Promise<void>;
  onOpenFollowing?: () => void;
  initialError: string | null;
  onClearInitialError: () => void;
}) {
  const toast = useToast();
  const startLinkGithub = useMutation(api.auth.startLinkWithGithub);
  const startLinkGoogle = useMutation(api.auth.startLinkWithGoogle);
  const startLinkEmail = useMutation(api.auth.startLinkEmail);
  const startAddPasskey = useMutation(api.auth.startAddPasskey);
  const finishAddPasskey = useMutation(api.auth.finishAddPasskey);
  const renamePasskey = useMutation(api.auth.renamePasskey);
  const deletePasskey = useMutation(api.auth.deletePasskey);

  const [displayName, setDisplayName] = useState(viewer.participant.displayName);
  const [savingName, setSavingName] = useState(false);
  const [savedName, setSavedName] = useState(false);
  const [linkingProvider, setLinkingProvider] = useState<string | null>(null);
  const [emailLinkSent, setEmailLinkSent] = useState(false);
  const [newPasskeyName, setNewPasskeyName] = useState("");
  const [passkeyBusy, setPasskeyBusy] = useState<string | null>(null);
  const [editingPasskeyId, setEditingPasskeyId] = useState<string | null>(null);
  const [editingPasskeyName, setEditingPasskeyName] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const displayedError = localError ?? (initialError ? mapCommunityAuthError(initialError) : null);
  const linkedSet = new Set(viewer.linkedProviders.map((entry) => entry.providerId));
  const passkeys = viewer.passkeys ?? [];
  const passkeysSupported = isPasskeySupported();
  const isSuspended = Boolean(viewer.access?.suspended);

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
    const redirectTo = `${window.location.origin}${returnPath}`;
    try {
      const started =
        provider === "github"
          ? await startLinkGithub({ redirectTo })
          : await startLinkGoogle({ redirectTo });
      savePendingOAuthFlow({
        provider,
        mode: "link",
        state: started.state,
        returnPath,
      });
      window.location.assign(started.redirect);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
      setLinkingProvider(null);
    }
  }

  async function handleSendEmailLinkVerification() {
    setLinkingProvider("email-link");
    setLocalError(null);
    onClearInitialError();
    const returnPath = currentSafeReturnPath();
    try {
      const result = await startLinkEmail({});
      if (!result.success) {
        setLocalError(
          mapCommunityAuthError(
            result.userError.error,
            "retryAfterMs" in result.userError ? result.userError.retryAfterMs : undefined,
          ),
        );
        return;
      }
      savePendingMagicLink({
        browserBinding: result.browserBinding,
        mode: "link",
        returnPath,
      });
      setEmailLinkSent(true);
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setLinkingProvider(null);
    }
  }

  async function handleAddPasskey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!passkeysSupported || isSuspended) return;
    setPasskeyBusy("add");
    setLocalError(null);
    onClearInitialError();
    const trimmed = newPasskeyName.trim();
    try {
      const [{ options }, { startRegistration }] = await Promise.all([
        startAddPasskey({}),
        import("@simplewebauthn/browser"),
      ]);
      const registration = await startRegistration({
        optionsJSON: {
          rp: options.rp,
          user: options.user,
          challenge: options.challenge,
          pubKeyCredParams: options.pubKeyCredParams.map((param) => ({
            type: "public-key" as const,
            alg: param.alg,
          })),
          timeout: options.timeout,
          excludeCredentials: options.excludeCredentials.map((cred) => {
            const transports = toAuthenticatorTransports(cred.transports);
            return {
              id: cred.id,
              type: "public-key" as const,
              ...(transports ? { transports } : {}),
            };
          }),
          authenticatorSelection: options.authenticatorSelection,
          attestation: options.attestation,
          extensions: options.extensions,
        },
      });
      const result = await finishAddPasskey({
        response: toPasskeyRegistrationPayload(registration),
        ...(trimmed ? { name: trimmed } : {}),
      });
      if (!result.success) {
        setLocalError(mapCommunityAuthError(result.userError.error));
        return;
      }
      setNewPasskeyName("");
      toast.show(t("community.auth.passkeyAdded"));
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPasskeyBusy(null);
    }
  }

  async function handleRenamePasskey(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const trimmed = editingPasskeyName.trim();
    if (!trimmed || isSuspended) return;
    setPasskeyBusy(`rename:${id}`);
    setLocalError(null);
    onClearInitialError();
    try {
      const result = await renamePasskey({ passkeyId: id, name: trimmed });
      if (!result.success) {
        setLocalError(mapCommunityAuthError(result.userError.error));
        return;
      }
      setEditingPasskeyId(null);
      setEditingPasskeyName("");
      toast.show(t("community.auth.passkeyRenamed"));
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPasskeyBusy(null);
    }
  }

  async function handleDeletePasskey(id: string) {
    if (isSuspended) return;
    setPasskeyBusy(`delete:${id}`);
    setLocalError(null);
    onClearInitialError();
    try {
      const result = await deletePasskey({ passkeyId: id });
      if (!result.success) {
        setLocalError(mapCommunityAuthError(result.userError.error));
        return;
      }
      if (editingPasskeyId === id) {
        setEditingPasskeyId(null);
        setEditingPasskeyName("");
      }
      toast.show(t("community.auth.passkeyRemoved"));
    } catch (error) {
      setLocalError(mapCommunityAuthError(extractAuthErrorCode(error)));
    } finally {
      setPasskeyBusy(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setLocalError(null);
          setSavedName(false);
          setEmailLinkSent(false);
          setEditingPasskeyId(null);
          setEditingPasskeyName("");
          setNewPasskeyName("");
          onClearInitialError();
        } else {
          setDisplayName(viewer.participant.displayName);
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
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

        {(methods.providers.length > 0 || methods.emailLink) && (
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
                {methods.emailLink && (
                  <div className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-medium text-foreground">
                        {t("community.auth.linkEmailLabel")}
                      </span>
                      {viewer.emailLinkEnabled ? (
                        <Badge variant="secondary">{t("community.auth.emailCodeEnabled")}</Badge>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={linkingProvider !== null}
                          onClick={() => void handleSendEmailLinkVerification()}
                        >
                          {linkingProvider === "email-link" ? (
                            <Spinner />
                          ) : (
                            <Mail className="size-3.5" aria-hidden="true" />
                          )}
                          <span>{t("community.auth.enableEmailLink")}</span>
                        </Button>
                      )}
                    </div>
                    {!viewer.emailLinkEnabled && emailLinkSent && (
                      <p role="status" className="m-0 text-xs text-muted-foreground">
                        {t("community.auth.linkEmailSent")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </section>
          </>
        )}
        {methods.passkey && (
          <>
            <Separator />
            <section className="flex flex-col gap-2.5">
              <h2 className="text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
                {t("community.auth.passkeysHeading")}
              </h2>
              {passkeys.length > 0 ? (
                <div className="flex flex-col divide-y divide-border/50">
                  {passkeys.map((entry) => {
                    const label = entry.name || t("community.auth.passkeyDefaultName");
                    const isEditing = editingPasskeyId === entry.id;
                    const busyRename = passkeyBusy === `rename:${entry.id}`;
                    const busyDelete = passkeyBusy === `delete:${entry.id}`;
                    return (
                      <div
                        key={entry.id}
                        className="flex items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
                      >
                        {isEditing ? (
                          <form
                            onSubmit={(event) => void handleRenamePasskey(event, entry.id)}
                            className="flex min-w-0 flex-1 items-center gap-1.5"
                          >
                            <Input
                              aria-label={t("community.auth.passkeyNameLabel")}
                              name="passkeyName"
                              type="text"
                              required
                              maxLength={80}
                              value={editingPasskeyName}
                              onChange={(event) => setEditingPasskeyName(event.target.value)}
                              disabled={passkeyBusy !== null}
                              className="h-8 text-sm"
                            />
                            <IconButton
                              type="submit"
                              label={t("community.auth.saveDisplayName")}
                              disabled={passkeyBusy !== null || !editingPasskeyName.trim()}
                            >
                              {busyRename ? <Spinner /> : <Check />}
                            </IconButton>
                            <IconButton
                              type="button"
                              label={t("common.action.cancel")}
                              disabled={passkeyBusy !== null}
                              onClick={() => {
                                setEditingPasskeyId(null);
                                setEditingPasskeyName("");
                              }}
                            >
                              <X />
                            </IconButton>
                          </form>
                        ) : (
                          <>
                            <div className="flex min-w-0 flex-1 items-center gap-2.5">
                              <KeyRound
                                className="size-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span
                                    dir="auto"
                                    className="truncate text-sm font-medium text-foreground"
                                  >
                                    {label}
                                  </span>
                                </div>
                                <p className="m-0 text-xs text-muted-foreground tabular-nums">
                                  {formatDate(entry.createdAt, { dateStyle: "medium" })}
                                </p>
                              </div>
                            </div>
                            {!isSuspended && (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <IconButton
                                  label={t("community.auth.renamePasskey", { name: label })}
                                  disabled={passkeyBusy !== null}
                                  onClick={() => {
                                    setEditingPasskeyId(entry.id);
                                    setEditingPasskeyName(entry.name ?? "");
                                  }}
                                >
                                  <Pencil />
                                </IconButton>
                                <IconButton
                                  label={t("community.auth.removePasskey", { name: label })}
                                  disabled={passkeyBusy !== null}
                                  onClick={() => void handleDeletePasskey(entry.id)}
                                >
                                  {busyDelete ? <Spinner /> : <Trash2 />}
                                </IconButton>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">
                  {t("community.auth.noPasskeys")}
                </p>
              )}
              {!isSuspended &&
                (passkeysSupported ? (
                  <form
                    onSubmit={(event) => void handleAddPasskey(event)}
                    className="flex items-center gap-2 pt-1"
                  >
                    <Input
                      aria-label={t("community.auth.passkeyNameLabel")}
                      name="newPasskeyName"
                      type="text"
                      maxLength={80}
                      placeholder={t("community.auth.passkeyNamePlaceholder")}
                      value={newPasskeyName}
                      onChange={(event) => setNewPasskeyName(event.target.value)}
                      disabled={passkeyBusy !== null}
                      className="h-8 text-sm"
                    />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      disabled={passkeyBusy !== null}
                      className="shrink-0"
                    >
                      {passkeyBusy === "add" ? (
                        <Spinner />
                      ) : (
                        <KeyRound className="size-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {passkeyBusy === "add"
                          ? t("community.auth.addingPasskey")
                          : t("community.auth.addPasskey")}
                      </span>
                    </Button>
                  </form>
                ) : (
                  <p className="m-0 text-xs text-muted-foreground">
                    {t("community.auth.passkeyUnsupported")}
                  </p>
                ))}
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

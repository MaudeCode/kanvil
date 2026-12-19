import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertCircle, Check, X } from "lucide-react";
import { t } from "@kanvil/contracts/i18n";
import { IconButton } from "@kanvil/ui/icon-button";

export interface ToastMessage {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "error";
}

interface ToastContextValue {
  readonly show: (message: string, tone?: "default" | "error") => void;
}

const ToastContext = createContext<ToastContextValue>({
  show: () => {},
});

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const show = useCallback((message: string, tone: "default" | "error" = "default") => {
    seqRef.current += 1;
    const id = seqRef.current;
    setToasts((current) => [...current.slice(-2), { id, message, tone }]);
    const timer = window.setTimeout(() => {
      timersRef.current.delete(id);
      setToasts((current) => current.filter((item) => item.id !== id));
    }, 3200);
    timersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2 sm:right-6 sm:bottom-6"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            className={`pointer-events-auto flex items-center gap-2 rounded-lg border py-1.5 pr-1.5 pl-3 text-xs font-medium shadow-float animate-in fade-in-0 slide-in-from-bottom-2 duration-150 ${
              toast.tone === "error"
                ? "border-destructive/40 bg-popover text-destructive"
                : "border-border/80 bg-popover text-popover-foreground"
            }`}
          >
            {toast.tone === "error" ? (
              <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Check className="size-3.5 shrink-0 text-[var(--success)]" aria-hidden="true" />
            )}
            <span className="min-w-0 break-words">{toast.message}</span>
            <IconButton
              size="icon-xs"
              label={t("shell.primitive.close")}
              onClick={() => dismiss(toast.id)}
            >
              <X />
            </IconButton>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

import { useEffect, useRef } from "react";

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function isInsideOverlay(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover-content"]',
    ),
  );
}

export function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      'button, a[href], summary, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [role="radio"]',
    ),
  );
}

export interface ShortcutOptions {
  readonly key: string;
  readonly meta?: boolean;
  readonly shift?: boolean;
  readonly enabled?: boolean;
  readonly allowInInput?: boolean;
  readonly allowInOverlay?: boolean;
  readonly allowOnInteractive?: boolean;
  readonly shouldHandle?: (event: KeyboardEvent) => boolean;
  readonly onTrigger: (event: KeyboardEvent) => void;
}

export function useShortcut({
  key,
  meta = false,
  shift = false,
  enabled = true,
  allowInInput = false,
  allowInOverlay = false,
  allowOnInteractive = false,
  shouldHandle,
  onTrigger,
}: ShortcutOptions) {
  const handlerRef = useRef(onTrigger);
  const guardRef = useRef(shouldHandle);
  useEffect(() => {
    handlerRef.current = onTrigger;
    guardRef.current = shouldHandle;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    const targetKey = key.toLowerCase();
    const isActivationKey = targetKey === "enter" || targetKey === " ";
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const hasMod = event.metaKey || event.ctrlKey;
      if (meta !== hasMod) return;
      if (!meta && event.altKey) return;
      if (shift && !event.shiftKey) return;
      if (!shift && event.shiftKey && targetKey.length === 1 && targetKey !== "?") return;

      const pressed = event.key.toLowerCase();
      if (pressed !== targetKey) return;

      if (!allowInInput && isTypingTarget(event.target)) return;
      if (!allowInOverlay && isInsideOverlay(event.target)) return;
      if (isActivationKey && !allowOnInteractive && isInteractiveTarget(event.target)) return;
      if (guardRef.current && !guardRef.current(event)) return;

      event.preventDefault();
      handlerRef.current(event);
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [allowInInput, allowInOverlay, allowOnInteractive, enabled, key, meta, shift]);
}

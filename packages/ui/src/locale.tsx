import { Fragment, useSyncExternalStore, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import {
  activeLocale,
  applyLocale,
  i18n,
  localePreference,
  resolveLocale,
  type Locale,
  type LocalePreference,
} from "@kanvil/contracts/i18n";

function subscribe(listener: () => void) {
  i18n.on("languageChanged", listener);
  return () => i18n.off("languageChanged", listener);
}

export function createBrowserLocale(options: {
  storageKey: string;
  onLoadLocale?: (locale: Locale) => Promise<void>;
  onResetLocale?: () => void;
}) {
  let latest = 0;

  function savedLocalePreference(): LocalePreference {
    try {
      return localePreference.parse(localStorage.getItem(options.storageKey));
    } catch {
      return "system";
    }
  }

  async function startLocale(preference: LocalePreference = savedLocalePreference()) {
    const locale = resolveLocale(preference, navigator.languages);
    const change = ++latest;
    try {
      await options.onLoadLocale?.(locale);
      if (change !== latest) return;
      await applyLocale(locale);
    } catch (error) {
      if (change !== latest) return;
      options.onResetLocale?.();
      console.error(error);
    }
    if (change === latest) document.documentElement.lang = activeLocale();
  }

  async function setLocalePreference(preference: LocalePreference) {
    try {
      if (preference === "system") localStorage.removeItem(options.storageKey);
      else localStorage.setItem(options.storageKey, preference);
    } catch {
      /* Without storage the choice lasts until the page reloads. */
    }
    await startLocale(preference);
  }

  function useLocalePreference() {
    const language = useSyncExternalStore(subscribe, () => i18n.language);
    return { preference: savedLocalePreference(), locale: language };
  }

  return { savedLocalePreference, startLocale, setLocalePreference, useLocalePreference };
}

export function LocaleRoot({ children }: { children: ReactNode }) {
  const language = useSyncExternalStore(subscribe, () => i18n.language);
  return (
    <I18nextProvider i18n={i18n}>
      <Fragment key={language}>{children}</Fragment>
    </I18nextProvider>
  );
}

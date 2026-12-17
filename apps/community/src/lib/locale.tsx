import { createBrowserLocale, LocaleRoot } from "@kanvil/ui/locale";

export const { savedLocalePreference, startLocale, setLocalePreference, useLocalePreference } =
  createBrowserLocale({
    storageKey: "kanvil-community:locale",
  });

export { LocaleRoot };

// The browser's interface language: the saved choice, loading its catalog and calendar wording,
// and the root that re-renders everything when it changes. Like the theme, the choice belongs to
// this browser and survives signing out, so the sign-in page reads in it too.
import type { DayPickerProps } from "react-day-picker";
import type { Locale } from "@kanvil/contracts/i18n";
import { createBrowserLocale, LocaleRoot } from "@kanvil/ui/locale";

type CalendarLocale = NonNullable<DayPickerProps["locale"]>;
const calendars: Record<Locale, () => Promise<CalendarLocale>> = {
  "az-AZ": async () => (await import("react-day-picker/locale/az")).az,
  "de-DE": async () => (await import("react-day-picker/locale/de")).de,
  "el-GR": async () => (await import("react-day-picker/locale/el")).el,
  "en-US": async () => (await import("react-day-picker/locale/en-US")).enUS,
  "es-ES": async () => (await import("react-day-picker/locale/es")).es,
  "fr-FR": async () => (await import("react-day-picker/locale/fr")).fr,
  "hi-IN": async () => (await import("react-day-picker/locale/hi")).hi,
  "id-ID": async () => (await import("react-day-picker/locale/id")).id,
  "it-IT": async () => (await import("react-day-picker/locale/it")).it,
  "ja-JP": async () => (await import("react-day-picker/locale/ja")).ja,
  "ko-KR": async () => (await import("react-day-picker/locale/ko")).ko,
  "mk-MK": async () => (await import("react-day-picker/locale/mk")).mk,
  "nl-NL": async () => (await import("react-day-picker/locale/nl")).nl,
  "pl-PL": async () => (await import("react-day-picker/locale/pl")).pl,
  "pt-BR": async () => (await import("react-day-picker/locale/pt-BR")).ptBR,
  "ru-RU": async () => (await import("react-day-picker/locale/ru")).ru,
  "tr-TR": async () => (await import("react-day-picker/locale/tr")).tr,
  "uk-UA": async () => (await import("react-day-picker/locale/uk")).uk,
  "vi-VN": async () => (await import("react-day-picker/locale/vi")).vi,
  "zh-CN": async () => (await import("react-day-picker/locale/zh-CN")).zhCN,
  "zh-TW": async () => (await import("react-day-picker/locale/zh-TW")).zhTW,
};
let calendar: CalendarLocale | undefined;
// Month and weekday names for the calendar in the interface language; English until one loads.
export const calendarLocale = () => calendar;

export const { savedLocalePreference, startLocale, setLocalePreference, useLocalePreference } =
  createBrowserLocale({
    storageKey: "kanvil:locale",
    onLoadLocale: async (locale) => {
      calendar = await calendars[locale]();
    },
    onResetLocale: () => {
      calendar = undefined;
    },
  });

export { LocaleRoot };

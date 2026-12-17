import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ThemeMode } from "@kanvil/contracts/theme";
import { z } from "zod";
import { labelTable, t } from "@kanvil/contracts/i18n";
import {
  builtInThemes,
  themeVariables,
  validateTheme,
  resolveThemeId,
  type ThemeDefinition,
} from "@kanvil/contracts/themes";

export const modeNames: Record<ThemeMode, string> = labelTable(
  ["light", "dark", "system"],
  (mode) => t(`settings.theme.mode.${mode}`),
);
export type ThemeAppearance = Exclude<ThemeMode, "system">;
const halvesSchema = z.object({ light: z.string().optional(), dark: z.string().optional() });

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Without storage the choice lasts until the page reloads. */
  }
}

function savedHalves(halvesKey: string): z.output<typeof halvesSchema> {
  try {
    return halvesSchema.parse(JSON.parse(readStorage(halvesKey) ?? "{}"));
  } catch {
    return {};
  }
}

function subscribeSystemAppearance(listener: () => void) {
  const media = matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

const systemIsDark = () => matchMedia("(prefers-color-scheme: dark)").matches;

function savedThemes(storageKey: string) {
  try {
    const values: unknown = JSON.parse(readStorage(storageKey) ?? "[]");
    return Array.isArray(values)
      ? values
          .slice(0, 50)
          .map(validateTheme)
          .filter((theme) => theme.id.startsWith("custom-"))
      : [];
  } catch {
    return [];
  }
}

type Themes = {
  mode: ThemeMode;
  resolved: ThemeAppearance;
  color: string;
  themes: ThemeDefinition[];
  customThemes: ThemeDefinition[];
  selected: ThemeDefinition;
  lightTheme: ThemeDefinition;
  darkTheme: ThemeDefinition;
  setMode: (mode: ThemeMode) => void;
  setColor: (id: string) => void;
  setColorForMode: (mode: ThemeAppearance, id: string) => void;
  save: (theme: ThemeDefinition) => void;
  remove: (id: string) => void;
  importThemes: (themes: ThemeDefinition[]) => void;
};

const ThemeContext = createContext<Themes | null>(null);

export function ThemeProvider({
  children,
  storagePrefix = "kanvil",
}: {
  children: ReactNode;
  storagePrefix?: string;
}) {
  const modeKey = `${storagePrefix}:theme`;
  const colorKey = `${storagePrefix}:color-theme`;
  const storageKey = `${storagePrefix}:custom-themes:v1`;
  const halvesKey = `${storagePrefix}:theme-halves:v1`;

  const [mode, setMode] = useState<ThemeMode>(() => {
    const saved = readStorage(modeKey);
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [customThemes, setCustomThemes] = useState(() => savedThemes(storageKey));
  const [color, setColor] = useState(() => resolveThemeId(readStorage(colorKey)));
  const [halves, setHalves] = useState(() => savedHalves(halvesKey));
  const prefersDark = useSyncExternalStore(subscribeSystemAppearance, systemIsDark);
  const resolved: ThemeAppearance = mode === "system" ? (prefersDark ? "dark" : "light") : mode;
  const themes = [...builtInThemes, ...customThemes];
  const base = themes.find((theme) => theme.id === color) ?? builtInThemes[0];
  const lightTheme =
    themes.find((theme) => theme.id === resolveThemeId(halves.light ?? base.id)) ?? base;
  const darkTheme =
    themes.find((theme) => theme.id === resolveThemeId(halves.dark ?? base.id)) ?? base;
  const selected = resolved === "light" ? lightTheme : darkTheme;

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved === "dark");
    root.style.colorScheme = resolved;
    root.dataset.theme = selected.id;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", selected[resolved].background);
    for (const [name, value] of Object.entries(themeVariables(selected[resolved])))
      root.style.setProperty(`--${name}`, value);
    writeStorage(modeKey, mode);
    writeStorage(colorKey, base.id);
    writeStorage(halvesKey, JSON.stringify(halves));
  }, [mode, selected, resolved, base.id, halves, modeKey, colorKey, halvesKey]);

  useEffect(() => {
    writeStorage(storageKey, JSON.stringify(customThemes));
  }, [customThemes, storageKey]);

  function importThemes(values: ThemeDefinition[]) {
    const valid = values.map(validateTheme);
    const merged = [
      ...new Map([...customThemes, ...valid].map((theme) => [theme.id, theme])).values(),
    ];
    if (merged.length > 50) throw new Error(t("settings.theme.tooMany"));
    setCustomThemes(merged);
  }

  function selectTheme(id: string) {
    setColor(id);
    setHalves({});
  }

  return (
    <ThemeContext
      value={{
        mode,
        resolved,
        color: lightTheme.id === darkTheme.id ? lightTheme.id : "",
        themes,
        customThemes,
        selected,
        lightTheme,
        darkTheme,
        setMode,
        setColor: (id) => {
          if (themes.some((theme) => theme.id === id)) {
            selectTheme(id);
          }
        },
        setColorForMode: (appearance, id) => {
          if (themes.some((theme) => theme.id === id))
            setHalves((current) => ({ ...current, [appearance]: id }));
        },
        save: (theme) => {
          importThemes([theme]);
          selectTheme(theme.id);
        },
        remove: (id) => {
          if (base.id === id) setColor(builtInThemes[0].id);
          setHalves((current) =>
            Object.fromEntries(Object.entries(current).filter(([, value]) => value !== id)),
          );
          setCustomThemes((current) => current.filter((theme) => theme.id !== id));
        },
        importThemes,
      }}
    >
      {children}
    </ThemeContext>
  );
}

export function useTheme() {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("ThemeProvider is missing");
  return value;
}

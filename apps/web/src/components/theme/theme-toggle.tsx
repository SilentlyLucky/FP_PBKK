"use client";

import { Laptop, Moon, Sun } from "lucide-react";
import { useSyncExternalStore, useCallback, useEffect, useState } from "react";

import {
  Menu,
  MenuContent,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@/components/ui/menu";
import {
  isThemePreference,
  readStoredPreference,
  resolveTheme,
  writeStoredPreference,
  type ThemePreference,
} from "@/lib/theme";

const options: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "Ikuti sistem" },
  { value: "dark", label: "Gelap" },
  { value: "light", label: "Terang" },
];

function applyTheme(preference: ThemePreference) {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = resolveTheme(preference, prefersDark);
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.colorScheme = theme;
}

function subscribeTheme(callback: () => void) {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}
export function ThemeToggle({ settings = false }: { settings?: boolean }) {
  const dark = useSyncExternalStore(
    subscribeTheme,
    () => document.documentElement.dataset.theme === "dark",
    () => false,
  );
  const [preference, setPreference] = useState<ThemePreference>("system");

  useEffect(() => {
    // Preferensi hanya ada di browser; dibaca setelah hidrasi supaya markup server tetap sama.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreference(readStoredPreference(window.localStorage));
    const sync = () => setPreference(readStoredPreference(window.localStorage));
    window.addEventListener("promptlab-theme", sync);
    return () => window.removeEventListener("promptlab-theme", sync);
  }, []);

  useEffect(() => {
    if (preference !== "system") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => applyTheme("system");
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [preference]);

  const choose = useCallback((value: string) => {
    if (!isThemePreference(value)) return;
    setPreference(value);
    writeStoredPreference(window.localStorage, value);
    applyTheme(value);
    window.dispatchEvent(new Event("promptlab-theme"));
  }, []);

  if (!settings)
    return (
      <button
        className="theme-switch"
        type="button"
        role="switch"
        aria-label="Tema gelap"
        aria-checked={dark}
        onClick={() => choose(dark ? "light" : "dark")}
      >
        {dark ? <Moon size={18} /> : <Sun size={18} />}
        <span className="nav-label">Tema gelap</span>
        <i aria-hidden />
      </button>
    );
  const Icon =
    preference === "dark" ? Moon : preference === "light" ? Sun : Laptop;
  const current = options.find((option) => option.value === preference);

  return (
    <Menu>
      <MenuTrigger
        aria-label="Tema tampilan"
        title="Tema tampilan"
        className="flex min-h-11 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-[13px] text-muted-foreground hover:bg-hover hover:text-foreground data-[state=open]:bg-active data-[state=open]:text-foreground"
      >
        <Icon aria-hidden="true" size={16} />
        <span className="nav-label">{current?.label}</span>
      </MenuTrigger>
      <MenuContent side="top" align="start" className="min-w-[180px]">
        <MenuRadioGroup value={preference} onValueChange={choose}>
          {options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

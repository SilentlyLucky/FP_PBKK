import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    rules: {
      // Existing components set loading state at the start of fetch effects.
      // Kept visible as a warning until they are refactored.
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  {
    settings: {
      next: { rootDir: "apps/web/" },
      react: { version: "19.3" },
    },
  },
  globalIgnores([
    ".local/**",
    "**/.next/**",
    "**/node_modules/**",
    "**/coverage/**",
    "packages/providers/src/codex/protocol/generated/**",
    "UI_UX_Reference_Pack/**",
    "*.jpg",
    "*.webp",
    "*.png",
  ]),
]);

// Copied from Alchemy's oxfmt.config.ts (vendor/alchemy).
import { defineConfig, type OxfmtConfig } from "oxfmt";

export default defineConfig({
  semi: true,
  singleQuote: false,
  tabWidth: 2,
  useTabs: false,
  printWidth: 100,
  endOfLine: "lf",
  trailingComma: "all",
  ternaries: true,
  sortPackageJson: true,
  insertFinalNewline: true,
  embeddedLanguageFormatting: "auto",
  sortImports: {
    newlinesBetween: false,
  },
  // images/traefik/plugins-local is upstream code, copied as is (scripts/vendor-traefik-plugin.sh).
  ignorePatterns: ["vendor/**", "**/*.md", "images/traefik/plugins-local/**"],
} satisfies OxfmtConfig);

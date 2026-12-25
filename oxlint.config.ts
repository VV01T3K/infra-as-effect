// Effect's presets (@effect/tsgo), oxlint's correctness, suspicious and perf categories, and the type-aware
// TypeScript rules Alchemy enables (vendor/alchemy/oxlint.config.ts).
import * as EffectPresets from "@effect/tsgo/oxlint-presets";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Struct from "effect/Struct";
import { defineConfig, type OxlintConfig } from "oxlint";

// Every Effect rule from every preset, as an error. A rule is turned off only with a reason, below.
const effectRules = Record.fromEntries(
  Array.map(
    Array.flatMap(Record.values(EffectPresets.presets), (preset) =>
      Struct.keys(preset.rules ?? {}),
    ),
    (rule) => [rule, "error"] as const,
  ),
);

export default defineConfig({
  options: {
    reportUnusedDisableDirectives: "error",
    typeAware: true,
    typeCheck: false,
  },
  plugins: ["import", "effecttsgo", "typescript", "node", "unicorn", "oxc", "promise"],
  categories: { correctness: "error", suspicious: "error", perf: "error" },
  ignorePatterns: ["vendor/**"],
  rules: {
    "no-irregular-whitespace": "off",
    "no-unused-vars": [
      "error",
      { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
    ],
    "no-useless-escape": "error",
    "require-yield": "off",

    ...effectRules,
    // For libraries that publish an API; this repo publishes none.
    "effecttsgo/api-stability-leak": "off",
    // For bundled code, so a bundler can drop a layer nobody uses; nothing here is bundled.
    "effecttsgo/no-static-layer-on-service": "off",
    // Effect 4 marks its platform modules (FileSystem, Path, process, http) unstable, and running ssh-keygen, ssh
    // and docker and calling the Proxmox API need them. tsconfig.json turns the same diagnostic off for the type
    // checker.
    "effecttsgo/unstable-api-usage": "off",

    "typescript/await-thenable": "error",
    "typescript/no-array-delete": "error",
    "typescript/no-base-to-string": "error",
    "typescript/no-duplicate-enum-values": "error",
    "typescript/no-duplicate-type-constituents": "error",
    "typescript/no-extra-non-null-assertion": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-for-in-array": "error",
    "typescript/no-implied-eval": "error",
    "typescript/no-meaningless-void-operator": "error",
    "typescript/no-misused-new": "error",
    "typescript/no-misused-spread": "error",
    "typescript/no-non-null-asserted-optional-chain": "error",
    "typescript/no-redundant-type-constituents": "error",
    "typescript/no-this-alias": "error",
    "typescript/no-unnecessary-parameter-property-assignment": "error",
    "typescript/no-unsafe-declaration-merging": "error",
    "typescript/no-unsafe-unary-minus": "error",
    "typescript/no-useless-default-assignment": "error",
    "typescript/no-useless-empty-export": "error",
    "typescript/no-wrapper-object-types": "error",
    "typescript/prefer-as-const": "error",
    "typescript/prefer-namespace-keyword": "error",
    "typescript/require-array-sort-compare": "error",
    "typescript/restrict-template-expressions": "error",
    "typescript/triple-slash-reference": "error",
    "typescript/unbound-method": "error",
    "typescript/no-unnecessary-condition": "error",
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/prefer-nullish-coalescing": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",

    "unicorn/no-new-array": "error",
    "unicorn/no-useless-fallback-in-spread": "error",
    "unicorn/no-useless-length-check": "error",
    "unicorn/no-useless-spread": "error",
    "unicorn/prefer-string-starts-ends-with": "error",
  },
  overrides: [
    {
      // One time limit for every test and hook, long enough for a loaded computer.
      files: ["test/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@alchemy.run/test/Bun",
                message:
                  "Use test/fixtures/Harness.ts: it is this harness, with the tests' time limit.",
              },
            ],
          },
        ],
      },
    },
    {
      // Alchemy's packages export `providers()` as a function, which this rule calls needless indirection. tsconfig.json
      // turns its type-checker suggestion off; lint keeps the rule everywhere else.
      files: ["src/**/Providers.ts"],
      rules: { "effecttsgo/lazy-effect": "off" },
    },
    {
      // Rule 7, "Data outlives guests": a component's volume declares its backup, or why it needs none.
      files: ["src/Proxy/**", "src/Git/**", "src/Backups/**"],
      rules: {
        "no-restricted-properties": [
          "error",
          {
            object: "Docker",
            property: "Volume",
            message:
              "Use Data.volume: it declares the volume's backup, or why it needs none (rule 7).",
          },
        ],
      },
    },
  ],
} satisfies OxlintConfig);

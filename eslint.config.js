import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

/**
 * Static analysis lane (PRD §36). Deliberately narrow: the rules here catch the classes
 * of mistake that the type system and the test suite cannot, and nothing else — a large
 * stylistic rule set would generate noise that trains people to ignore the output.
 */
export default [
  {
    ignores: ["dist/**", "node_modules/**", "evidence/**"],
  },
  {
    files: ["src/**/*.ts", "tests/**/*.ts", "*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        // All enabled rules are syntactic; constructing a second TypeScript program here
        // used 63s in CI. Semantic checking belongs to pnpm typecheck.
        ecmaVersion: 2023,
        sourceType: "module",
      },
    },
    plugins: { "@typescript-eslint": tseslint },
    rules: {
      // `as any` is forbidden outright; the codebase uses type guards and generics.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
      "no-console": ["error", { allow: ["error"] }],
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-var": "error",
      "prefer-const": "error",
    },
  },
  {
    // Entrypoints print to stdout on purpose; that is their interface.
    files: ["src/cli/**/*.ts", "src/daemon/agentcpd.ts", "src/tools/**/*.ts"],
    rules: { "no-console": "off" },
  },
  {
    // #1450 — core, domain and db import only downward. An upward value import can close an
    // init-order cycle, where which module evaluates first decides whether a `const` is initialised
    // when the other reads it. Type imports carry no runtime edge. The four modules named are
    // database.ts's capability brand checks; state-admin.ts is the agentcpd-state bin.
    files: ["src/core/**/*.ts", "src/domain/**/*.ts", "src/db/**/*.ts"],
    ignores: ["src/db/state-admin.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", {
        patterns: [{
          regex: "^\\.\\./(?!(core|domain|db)/|ingress/ingress-guard\\.ts$|registry/canonical-self-claim\\.ts$|outbox/outbox\\.ts$|run/worker-turn\\.ts$)",
          allowTypeImports: true,
          message: "core, domain and db value-import only from core, domain and db: an upward value import closes an init-order cycle.",
        }],
      }],
    },
  },
];

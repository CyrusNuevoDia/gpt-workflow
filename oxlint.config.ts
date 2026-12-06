import { defineConfig } from "oxlint"
import core from "ultracite/oxlint/core"

export default defineConfig({
  env: core.env,
  extends: [core],
  ignorePatterns: [
    ...core.ignorePatterns,
    ".claude/workflows/**",
    ".codex/workflows/**",
    "video/**"
  ],
  globals: { Bun: "readonly" },
  rules: {
    "typescript/consistent-type-definitions": ["error", "type"],

    // Rules with no Biome counterpart in Ultracite's Biome preset. The code
    // follows the opposite convention in many places, so adopting them would
    // be a codebase-wide rewrite rather than part of a tooling swap.
    "func-style": "off",
    "no-use-before-define": "off",
    "import/consistent-type-specifier-style": "off",
    "unicorn/import-style": "off",
    "unicorn/text-encoding-identifier-case": "off",
    "require-unicode-regexp": "off",
    "prefer-named-capture-group": "off",
    "unicorn/no-await-expression-member": "off",
    "unicorn/switch-case-braces": "off",
    "unicorn/consistent-existence-index-check": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/catch-error-name": "off",
    "unicorn/prefer-type-error": "off",
    "unicorn/prefer-class-fields": "off",
    "unicorn/no-unreadable-array-destructuring": "off",
    "unicorn/prefer-string-replace-all": "off",
    "unicorn/prefer-code-point": "off",
    "unicorn/prefer-ternary": "off",
    "unicorn/prefer-number-coercion": "off",
    "unicorn/prefer-import-meta-properties": "off",
    "unicorn/no-useless-fallback-in-spread": "off",
    "typescript/no-invalid-void-type": "off",
    "typescript/consistent-indexed-object-style": "off",
    "typescript/consistent-generic-constructors": "off",
    "class-methods-use-this": "off",
    "max-classes-per-file": "off",
    "promise/prefer-await-to-callbacks": "off",
    "promise/avoid-new": "off",
    "promise/param-names": "off",
    "promise/prefer-catch": "off",
    "node/callback-return": "off",
    // These four call sites hand rejections to a second then() argument or a
    // promise that already catches, which these rules don't follow.
    "promise/catch-or-return": "off",
    "promise/always-return": "off",

    // Rules whose Biome counterpart passed this code but whose oxlint version
    // flags more: useConsistentArrayType, noUselessUndefined,
    // and noExcessiveCognitiveComplexity (oxlint measures cyclomatic
    // complexity, which flags long but flat dispatchers).
    "typescript/array-type": "off",
    "unicorn/no-useless-undefined": "off",
    complexity: "off",

    // Low-count findings that may point at real issues. Off to keep this
    // change to tooling; worth fixing and re-enabling separately.
    "require-await": "off",
    "no-useless-return": "off",
    "no-promise-executor-return": "off",
    "unicorn/no-array-sort": "off"
  }
})

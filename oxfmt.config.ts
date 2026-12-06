import { defineConfig } from "oxfmt"
import ultracite from "ultracite/oxfmt"

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    ".claude/workflows/**",
    ".codex/workflows/**",
    "video/**",
    // Biome never formatted Markdown, and the Python SDK has its own toolchain.
    "**/*.md",
    "sdks/**"
  ],
  semi: false,
  trailingComma: "none"
})

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Clean Architecture: dependencies point inward. The lint fails when the domain imports an outer layer or a
// framework, when a use case imports an adapter or the web layer, or when an adapter imports the web layer.
// The domain may use the Node.js standard library (node:crypto for the signature), but no package.
const frameworks = ["fastify", "pino", "@opentelemetry/api"];
const outer = (layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/", "helm/"] },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks.map((name) => ({ name, message: "The domain stays pure: no framework, no driver." })),
          patterns: [
            { group: [...outer(["usecases", "adapters", "web"]), "**/config.js", "**/main.js", "**/compose.js"], message: "The domain imports no outer layer." },
          ],
        },
      ],
    },
  },
  {
    files: ["src/usecases/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks.map((name) => ({ name, message: "Use cases depend on ports, not on frameworks." })),
          patterns: [{ group: [...outer(["adapters", "web"]), "**/config.js", "**/main.js", "**/compose.js"], message: "Use cases import the domain and their ports only." }],
        },
      ],
    },
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["**/web/**", "../web", "../../web", "**/main.js", "**/compose.js"], message: "Adapters import neither the web layer nor the composition." }] }],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Parsed JSON bodies are untyped on purpose in tests.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);

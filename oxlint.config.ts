import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { jsPluginSettings, selectJsPlugins } from "ultracite/oxlint/js-plugins";
import react from "ultracite/oxlint/react";
import shadcn from "ultracite/oxlint/shadcn";
import tanstack from "ultracite/oxlint/tanstack";
import tanstackJsPlugins from "ultracite/oxlint/tanstack/js-plugins";

const jsPlugins = selectJsPlugins(["github", "sonarjs", "react-doctor"]);

const noServerCode = {
  message: "The browser and the CLI share this code; keep server code out.",
  regex: "(^|/)server/",
};

export default defineConfig({
  extends: [
    core,
    react,
    tanstack,
    tanstackJsPlugins,
    antiSlop,
    jsPlugins,
    shadcn,
  ],
  ignorePatterns: core.ignorePatterns,
  jsPlugins: [...jsPlugins.jsPlugins, ...(shadcn.jsPlugins ?? [])],
  options: { reportUnusedDisableDirectives: "error", typeAware: true },
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: [
          {
            allowTypeImports: true,
            importNames: ["SQL", "S3Client"],
            message:
              "Use the Db or Storage service; only src/server/db and src/server/storage own clients.",
            name: "bun",
          },
          {
            allowTypeImports: true,
            message:
              "Import LazyMarkdownEditor from ~/components/lazy-editor, which keeps Tiptap out of the main chunk.",
            name: "~/components/markdown-editor",
          },
        ],
        patterns: [
          {
            message:
              "Use the wrapper in src/components/ui, which closes on Android's system Back; a popup built here must call useCloseOnBack itself.",
            regex: "^@base-ui/react/(alert-dialog|dialog|drawer|popover)$",
          },
        ],
      },
    ],
  },
  overrides: [
    {
      files: ["src/contract/**"],
      rules: {
        "no-restricted-imports": ["error", { patterns: [noServerCode] }],
      },
    },
    {
      files: ["cli/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              noServerCode,
              {
                group: [
                  "*",
                  "!node:*",
                  "!node:*/*",
                  "!commander",
                  "!effect",
                  "!effect/*",
                  "!./**",
                  "!../**",
                ],
                message:
                  "The CLI is one small file for Node: use node:*, effect, commander or src/lib.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/server/**"],
      rules: {
        "no-restricted-globals": [
          "error",
          {
            message:
              "Call other services with sendJson from src/server/integrations/http.ts.",
            name: "fetch",
          },
        ],
        "node/no-process-env": "error",
      },
    },
    {
      files: ["src/server/config.ts"],
      rules: { "node/no-process-env": "off" },
    },
    {
      // Scripts and tests open scratch databases and buckets of their own.
      files: [
        "src/components/ui/**",
        "src/server/db/**",
        "src/server/storage/**",
        "scripts/**/*",
        "test/**",
        "**/*.test.ts",
      ],
      rules: {
        "no-restricted-globals": "off",
        "no-restricted-imports": "off",
        "node/no-process-env": "off",
      },
    },
    {
      // Registry code that the shadcn CLI updates: these are the rules it
      // breaks, every other rule still applies.
      files: ["src/components/ui/**"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
        "func-style": "off",
        "github/a11y-aria-label-is-well-formatted": "off",
        "github/a11y-no-title-attribute": "off",
        "import/consistent-type-specifier-style": "off",
        "jsx-a11y/click-events-have-key-events": "off",
        "jsx-a11y/label-has-associated-control": "off",
        "jsx-a11y/no-noninteractive-element-interactions": "off",
        "jsx-a11y/prefer-tag-over-role": "off",
        "no-eq-null": "off",
        "no-negated-condition": "off",
        "no-param-reassign": "off",
        "no-shadow": "off",
        "no-unused-expressions": "off",
        "no-use-before-define": "off",
        eqeqeq: "off",
        complexity: "off",
        "react-doctor/js-combine-iterations": "off",
        "react-doctor/no-array-index-as-key": "off",
        "react-doctor/only-export-components": "off",
        "react-doctor/prefer-dynamic-import": "off",
        "react-doctor/rerender-memo-before-early-return": "off",
        "react-hooks/exhaustive-deps": "off",
        "react/button-has-type": "off",
        "react/function-component-definition": "off",
        "react/hook-use-state": "off",
        "react/jsx-no-constructed-context-values": "off",
        "react/no-danger": "off",
        "react/no-object-type-as-default-prop": "off",
        "react/no-unstable-nested-components": "off",
        "react/todo": "off",
        "shadcn/no-inline-styles": "off",
        "sonarjs/expression-complexity": "off",
        "sonarjs/function-name": "off",
        "sonarjs/max-union-size": "off",
        "sonarjs/no-wildcard-import": "off",
        "sonarjs/pseudo-random": "off",
        "typescript/consistent-return": "off",
        "typescript/no-confusing-void-expression": "off",
        "typescript/no-deprecated": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/prefer-nullish-coalescing": "off",
        "typescript/promise-function-async": "off",
        "typescript/restrict-template-expressions": "off",
        "typescript/strict-boolean-expressions": "off",
        "unicorn/no-document-cookie": "off",
      },
    },
    {
      // These rules misread Effect: Effect.gen and Effect.fn take anonymous
      // generators, Schema.TaggedError<Self>()(...) looks like an Error made
      // without new, and Effect.map(self, f) like an array method.
      files: [
        "cli/**",
        "scripts/**",
        "src/contract/**",
        "src/lib/**",
        "src/server/**",
        "test/**",
      ],
      rules: {
        "func-names": ["error", "always", { generators: "never" }],
        "github/array-foreach": "off",
        "max-classes-per-file": "off",
        "unicorn/no-array-method-this-argument": "off",
        "unicorn/throw-new-error": "off",
      },
    },
    {
      // react-doctor checks these only when the path of the checkout contains
      // a src/ segment. Migrations, the demo and CLI uploads await in order.
      files: ["cli/**", "scripts/**"],
      rules: {
        "react-doctor/async-await-in-loop": "off",
        "react-doctor/server-sequential-independent-await": "off",
      },
    },
  ],
  settings: jsPluginSettings,
});

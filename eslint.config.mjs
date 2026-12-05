import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
    {
        files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
        extends: [js.configs.recommended],
        languageOptions: {
            globals: globals.node,
        },
        linterOptions: {
            reportUnusedDisableDirectives: "error",
        },
        rules: {
            // Transcript cleanup deliberately matches ANSI and control bytes.
            "no-control-regex": "off",
        },
    },
    {
        files: ["ui/**/*.js"],
        languageOptions: {
            globals: globals.browser,
        },
    },
    {
        files: ["**/*.{ts,mts,cts}"],
        extends: [tseslint.configs.recommended],
        rules: {
            "@typescript-eslint/no-unused-vars": [
                "error",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                },
            ],
        },
    },
);

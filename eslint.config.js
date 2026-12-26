"use strict";

const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
    js.configs.recommended,
    { linterOptions: { reportUnusedDisableDirectives: "off" } },
    {
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: "commonjs",
            globals: {
                ...globals.node,
                // page.evaluate() callbacks run in the browser.
                ...globals.browser,
            },
        },
        rules: {
            // Falcon's logging convention (see CLAUDE.md): production code
            // under src/ must log through utils/Logger, not raw console
            // calls. CLI entry points that intentionally print to stdout
            // use a per-line eslint-disable with a reason instead.
            "no-console": "off",
            // The existing codebase has many intentionally-unused function
            // parameters (callback signatures, destructuring for clarity)
            // predating this config; turning the rule fully off here avoids
            // a mass reformat/edit pass unrelated to this change.
            "no-unused-vars": "off",
            // Several regression tests intentionally match raw control
            // bytes/ANSI escapes (e.g. stripping terminal codes); flagging
            // every such regex across many pre-existing files is not a real
            // defect here.
            "no-control-regex": "off",
            // Pre-existing test helpers use `{}` catch/else blocks and an
            // assign-then-reassign pattern across many files predating this
            // config; not real defects, so not worth a mass edit pass.
            "no-empty": "off",
            "no-useless-assignment": "off",
            // Pre-existing regexes/escapes/whitespace in test fixtures and
            // tools predate this config and are not real defects.
            "no-regex-spaces": "off",
            "no-useless-escape": "off",
            // Several errors drop the cause on purpose so parser or driver
            // text cannot carry file contents or secrets into messages.
            "preserve-caught-error": "off",
            "no-irregular-whitespace": "off",
        },
    },
    {
        files: ["src/**/*.js"],
        rules: {
            "no-console": "error",
        },
    },
    {
        ignores: [
            "node_modules/**",
            ".npm-dist/**",
            "reports/**",
            "test-results/**",
            "allure-report/**",
            "allure-results/**",
            "data/**",
            "benchmarks/**",
            "docs/**",
            // Separate ESM package with its own toolchain.
            "site/**",
        ],
    },
];

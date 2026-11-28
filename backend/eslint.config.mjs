import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
    {
        ...eslint.configs.recommended,
        files: ["src/lib/authorities*.ts"],
    },
    ...tseslint.configs.recommended.map((config) => ({
        ...config,
        files: ["src/lib/authorities*.ts"],
    })),
    {
        files: ["src/lib/authorities*.ts"],
        languageOptions: { globals: globals.node },
        rules: {
            "no-control-regex": "off",
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-unused-vars": [
                "error",
                { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
            ],
        },
    },
    {
        files: ["src/lib/authoritiesSourceOperations.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        {
                            name: "./authoritiesBookCore",
                            message: "Shared Authorities source operations must stay decoupled from book-only modules.",
                        },
                        {
                            name: "./authoritiesBookSources",
                            message: "Shared Authorities source operations must stay decoupled from book-only modules.",
                        },
                    ],
                },
            ],
        },
    },
);

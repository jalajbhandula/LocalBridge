// LocalBridge ESLint configuration.
// Runtime code stays dependency-free; ESLint is development-only tooling.
export default [
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-floating-decimal": "error",
      "no-implicit-globals": "error",
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-var": "error",
      "prefer-const": "error",
      eqeqeq: ["error", "smart"],
    },
  },
  {
    ignores: [
      "dist",
      "node_modules",
      ".worktrees",
      "localbridge-captures",
      ".qa-localbridge",
    ],
  },
];

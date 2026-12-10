import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// eslint-config-next 16 ships native flat config, so the FlatCompat bridge
// (@eslint/eslintrc) is no longer needed to load it.
const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Build output and generated files. `next lint` skipped these on its own;
  // the ESLint CLI needs them listed.
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
  {
    rules: {
      // Allow intentionally-unused params/vars prefixed with _
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // Allow @ts-nocheck and @ts-expect-error when accompanied by a
      // description (>= 20 chars). Used in @react-pdf/renderer files
      // where class-based components fail @types/react 19.2 strict JSX.
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": "allow-with-description",
          "ts-ignore": true,
          "ts-nocheck": "allow-with-description",
          "ts-check": false,
          minimumDescriptionLength: 20,
        },
      ],
      // eslint-config-next 16 brings eslint-plugin-react-hooks 7, whose
      // React Compiler rules arrive as errors. These seven fire on code that
      // worked under Next 15 (89 places when this was written). The React
      // Compiler is not turned on here, so they are warnings for now and
      // stay visible in lint output. Moving them back to "error" means
      // fixing those places first.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/static-components": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/use-memo": "warn",
    },
  },
]);

export default eslintConfig;

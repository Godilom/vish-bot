// ESLint (TD-07): только правила, которые ловят ошибки, без стиля —
// форматирование здесь не спорят. Запуск: npm run lint (и в CI).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "recorder/**", "ai-bot/**", "status/**", "assets/**", "scripts/**", "coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      // Строгий tsc уже ловит неиспользуемое и any; здесь — то, чего он не видит.
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      // «let x = []; try { x = … } catch { x = [] }» — нарочно, для читаемости.
      "no-useless-assignment": "off",
      // Неразрывные пробелы в русских текстах сообщений — нарочно.
      "no-irregular-whitespace": ["error", { skipStrings: true, skipComments: true, skipTemplates: true, skipRegExps: true }],
    },
  },
);

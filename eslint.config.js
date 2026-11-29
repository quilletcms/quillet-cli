import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import prettier from 'eslint-config-prettier'

export default tseslint.config(
  // Other checkouts of this repository kept inside it are gitignored, but eslint would lint them otherwise.
  { ignores: ['dist/**', 'coverage/**', 'src/api/schema.ts', '.*/worktrees/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  prettier,
  { files: ['**/*.ts'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  { files: ['**/*.js', '**/*.mjs'], languageOptions: { globals: globals.node } },
)

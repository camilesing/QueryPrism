import eslint from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['eslint.config.ts'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // Batch 7: jest globals only where tests live — the old blanket block
  // injected describe/it/expect into PRODUCTION lint scope.
  {
    files: ['src/**/*.spec.ts', 'src/testing/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.jest,
      },
    },
  },
  // Test hygiene (AIR — automatic): a spec verifies through expect() only.
  // console output inside a test is either a leftover debug statement or a
  // result that would need human inspection. Test infrastructure
  // (global-setup, helpers) still logs its progress.
  {
    files: ['src/**/*.spec.ts', 'test/**/*.e2e-spec.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      // The `_` prefix marks intentionally-unused params/vars/caught-errors
      // (stub handlers, ignored DTOs). Standard convention.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'prettier/prettier': ['error', { endOfLine: 'lf' }],
    },
  },
  // Jest assertions reference methods as values (`expect(obj.spy)
  // .toHaveBeenCalledWith`); the type-checked `unbound-method` rule mis-flags
  // those. `jest.fn()` mocks are inherently typed `any`, so accessing
  // `.mock.calls[0][0].data` triggers `no-unsafe-member-access`/`-assignment`
  // even with a cast — these are unavoidable in mock-introspection specs
  // (esp. for non-deterministic values like AES ciphertext, where
  // `toHaveBeenCalledWith` can't assert the exact arg). Standard Jest+TS override.
  {
    files: ['**/*.spec.ts', '**/*.e2e-spec.ts', 'test/**/*.ts'],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
    },
  },
  // ── Architecture ratchets ──────────────────────────────────────────────
  // File-size ratchet: defaults cap every source file; files already past
  // the cap are pinned at their current size so they can only shrink.
  // Growing a pinned file past its baseline fails lint — lower the
  // baseline in the same change that shrinks the file. Values track
  // `wc -l` (blank lines and comments counted).
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.spec.ts'],
    rules: {
      'max-lines': ['error', { max: 900 }],
    },
  },
  {
    files: ['src/**/*.spec.ts', 'test/**/*.ts'],
    rules: {
      'max-lines': ['error', { max: 2500 }],
    },
  },
  {
    files: ['src/chat/chat.service.ts'],
    // 3412 → 3399 (item 17): the pure prompt builders moved to
    // prompt-rounds.ts. 3399 → 3373: withQuotaCharge now delegates to the
    // shared quota/charge-generator.ts. 3373 → 3369: a clarify resume's
    // forced-table resolution moved to clarify-resume.ts. 3369 → 3368: the
    // values pause no longer waits for a second domain rejection. 3248 → 3247
    // (semantic-layer plan M2): recallNarrowedSchema moved to schema-recall.ts,
    // which also owns the junction exclusion wired in at its call sites.
    // 3247 → 3245 (semantic-layer plan M4): the two deterministic intent
    // gates share one call (chat/intent-gates.ts). 3245 → 3220 (interrupted
    // stream recovery): finishRecord's writes moved to record-finish.ts
    // (finishRecordWrites), shared with the startup sweep
    // InterruptedRecordRecovery; chat.service keeps a one-line delegate.
    // 3220 → 3245 (black-box round): the degraded clarify pool is ranked by
    // keyword match (rankPoolByKeywords call) and a need_clarify that can no
    // longer pause surfaces the model's reason; markInterruptedIfUnfinished
    // lives in record-finish.ts, chat.service keeps a one-line delegate.
    rules: { 'max-lines': ['error', { max: 3245 }] },
  },
  {
    files: ['src/datasource/datasource.service.ts'],
    // 1312 → 1318 (semantic-layer plan M2): recallTables forwards the junction
    // exclusion to rankTables — plumbing only; the derivation itself lives in
    // chat/schema-recall.ts. 1318 → 1322 (plan M7): getMSchema maps every
    // checked table once so buildMSchema can see the unstuffed prefix copies;
    // the family rule itself lives in datasource/table-families.ts.
    // 1322 → 1333 (black-box round): create refuses a duplicate name within
    // the workspace (count + 400) — the list and the chat picker render by
    // name, so two rows with one name were indistinguishable.
    rules: { 'max-lines': ['error', { max: 1333 }] },
  },
  {
    files: ['src/semantic/semantic.service.ts'],
    rules: { 'max-lines': ['error', { max: 1351 }] },
  },
  // Test infrastructure (src/testing) is spec-only. Guards against a
  // production module importing a helper and shipping it in dist —
  // tsconfig.build.json excludes the folder, so such an import would also
  // break the build.
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.spec.ts', 'src/testing/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['**/testing', '**/testing/*'] }] },
      ],
    },
  },
  // Import boundaries: lower layers must not reach upward into feature
  // modules. Verified clean at introduction (2026-12): llm→chat and
  // common→business are both zero. Known deliberate exception, not yet
  // enforced: datasource imports chat/sql-safety.service; tighten that
  // direction when the safety service moves home.
  {
    files: ['src/llm/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['../chat', '../chat/*'] }] },
      ],
    },
  },
  // One brace group for every depth: `../x` only matched files directly under
  // common/, so common/dtos/* reached business modules through `../../x`.
  ...['../', '../../'].map((up) => ({
    files: ['src/common/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                `${up}{auth,chat,datasource,llm,permission,semantic,mcp,meta,regression,quota,metadata-sync,user,workspace,audit,ai-model,apikey,appearance,assistant,chart,custom-prompt,dashboard,database,embedded,embedding,parameter,recommended-problem,skill,system-variable,vector}`,
                `${up}{auth,chat,datasource,llm,permission,semantic,mcp,meta,regression,quota,metadata-sync,user,workspace,audit,ai-model,apikey,appearance,assistant,chart,custom-prompt,dashboard,database,embedded,embedding,parameter,recommended-problem,skill,system-variable,vector}/*`,
              ],
            },
          ],
        },
      ],
    },
  })),
);

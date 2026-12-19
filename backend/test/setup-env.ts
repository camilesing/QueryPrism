// Runs in every Jest worker before the test modules load. Ensures AppModule /
// PrismaClient connect to the `_test` database derived from DATABASE_URL, and
// wires the production i18n facade to the test dictionary — e2e bootstraps
// Test.createTestingModule directly (main.ts is not executed), so without this
// `tr()` would return raw keys instead of messages.
import { setI18n } from '../src/common/i18n/translate';
import { createTestI18n } from '../src/common/i18n/test-i18n';
import { applyTestDatabaseUrl } from './test-db-url';

applyTestDatabaseUrl();
// dotenv loaded backend/.env above: a developer's LLM_API_KEY would make
// LlmService.resolveModel fall back to the env model for any AiModel row
// without an apiKey, so "no network" e2e cases (aimodel status, chat with
// mock providers) could reach a real provider. The suite is hermetic.
process.env.LLM_API_KEY = '';
setI18n(createTestI18n());

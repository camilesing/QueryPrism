// Jest `setupFiles` entry (package.json → jest.setupFiles). Wires the test
// i18n dictionary BEFORE each spec module loads, so tr() returns real
// messages without per-spec setI18n(createTestI18n()) boilerplate. Specs that
// exercise the pre-bootstrap behaviour (tr() → raw key) call setI18n(null)
// themselves to make that intent explicit.
import { setI18n } from '../common/i18n/translate';
import { createTestI18n } from '../common/i18n/test-i18n';

setI18n(createTestI18n());

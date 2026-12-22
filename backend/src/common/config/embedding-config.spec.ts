// Spec for the runtime embedding-config resolver: priority chain (saved
// SystemVariable > env > code default) and strict saved-value parsing.
import {
  EMBEDDING_PARAMETER_KEYS,
  parseEmbeddingParameter,
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from './embedding-config';

const ENV_KEYS = [
  'TABLE_EMBEDDING_ENABLED',
  'TABLE_EMBEDDING_ALPHA',
  'TABLE_EMBEDDING_TOP_K',
  'DS_EMBEDDING_COUNT',
  'CLARIFY_ENABLED',
  'CLARIFY_TABLE_THRESHOLD',
  'CLARIFY_MAX_SELECT',
  'CLARIFY_MAX_ROUNDS',
  'SEMANTIC_ENABLED',
  'SEMANTIC_MAX_TABLES',
  'SEMANTIC_ENUM_MAX_VALUES',
  'SEMANTIC_ENUM_SCAN_ROWS',
  'SEMANTIC_ENUM_COOLDOWN',
  'SEMANTIC_PROPOSAL_SAMPLE_ROWS',
  'METRIC_ENABLED',
  'METRIC_MAX_DEFINITIONS',
  'NAMING_ENABLED',
  'JOIN_BRIDGE_MAX_HOPS',
  'RETRY_MAX_ROUNDS',
];

function makePrisma(rows: { name: string; value: unknown }[] = []) {
  return {
    systemVariable: {
      findMany: jest.fn().mockResolvedValue(rows),
    },
  };
}

describe('parseEmbeddingParameter', () => {
  it('accepts a valid IANA zone or an empty string for llm.timezone', () => {
    expect(parseEmbeddingParameter('llmTimezone', ' Asia/Shanghai ')).toBe(
      'Asia/Shanghai',
    );
    expect(parseEmbeddingParameter('llmTimezone', '')).toBe('');
    expect(() =>
      parseEmbeddingParameter('llmTimezone', 'Mars/Olympus'),
    ).toThrow();
    expect(() => parseEmbeddingParameter('llmTimezone', true)).toThrow();
  });

  it('accepts real booleans and "true"/"false" strings only', () => {
    expect(parseEmbeddingParameter('tableEnabled', true)).toBe(true);
    expect(parseEmbeddingParameter('tableEnabled', 'false')).toBe(false);
    expect(() => parseEmbeddingParameter('tableEnabled', 1)).toThrow();
    expect(() => parseEmbeddingParameter('tableEnabled', 'yes')).toThrow();
    expect(() => parseEmbeddingParameter('tableEnabled', null)).toThrow();
  });

  it('counts must be positive integer strings/numbers', () => {
    expect(parseEmbeddingParameter('datasourceCount', 10)).toBe(10);
    expect(parseEmbeddingParameter('datasourceCount', '3')).toBe(3);
    expect(() => parseEmbeddingParameter('datasourceCount', 0)).toThrow();
    expect(() => parseEmbeddingParameter('datasourceCount', -2)).toThrow();
    expect(() => parseEmbeddingParameter('datasourceCount', '2.5')).toThrow();
    expect(() => parseEmbeddingParameter('datasourceCount', true)).toThrow();
  });

  it('alpha must be a finite number within [0,1]', () => {
    expect(parseEmbeddingParameter('tableAlpha', 0.4)).toBe(0.4);
    expect(parseEmbeddingParameter('tableAlpha', '0.7')).toBe(0.7);
    expect(parseEmbeddingParameter('tableAlpha', 0)).toBe(0);
    expect(parseEmbeddingParameter('tableAlpha', 1)).toBe(1);
    expect(() => parseEmbeddingParameter('tableAlpha', 1.2)).toThrow();
    expect(() => parseEmbeddingParameter('tableAlpha', -0.1)).toThrow();
    expect(() => parseEmbeddingParameter('tableAlpha', 'abc')).toThrow();
    expect(() => parseEmbeddingParameter('tableAlpha', true)).toThrow();
  });

  it('retry.max_rounds is a non-negative integer (0 = retries off)', () => {
    expect(parseEmbeddingParameter('retryMaxRounds', 0)).toBe(0);
    expect(parseEmbeddingParameter('retryMaxRounds', '4')).toBe(4);
    expect(() => parseEmbeddingParameter('retryMaxRounds', -1)).toThrow();
    expect(() => parseEmbeddingParameter('retryMaxRounds', '1.5')).toThrow();
    expect(() => parseEmbeddingParameter('retryMaxRounds', true)).toThrow();
    expect(() => parseEmbeddingParameter('retryMaxRounds', null)).toThrow();
    // every other count still rejects 0
    expect(() => parseEmbeddingParameter('clarifyMaxRounds', 0)).toThrow();
  });
});

describe('resolveEmbeddingConfig', () => {
  const ORIGINAL_ENV: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of ENV_KEYS) {
      ORIGINAL_ENV[k] = process.env[k];
      delete process.env[k];
    }
  });
  beforeEach(() => {
    // tests mutate env — reset to the beforeAll baseline between cases
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('returns code defaults when nothing is saved or set in env', async () => {
    const cfg = await resolveEmbeddingConfig(makePrisma() as never);
    expect(cfg).toEqual({
      tableEnabled: true,
      tableAlpha: 0.4,
      tableTopK: 3,
      datasourceCount: 10,
      clarifyEnabled: true,
      clarifyTableThreshold: 3,
      clarifyMaxSelect: 3,
      clarifyMaxRounds: 1,
      semanticEnabled: true,
      semanticMaxTables: 3,
      semanticEnumMaxValues: 50,
      semanticEnumScanRows: 10000,
      semanticEnumCooldown: 60,
      semanticProposalSampleRows: 200,
      metricEnabled: true,
      metricMaxDefinitions: 5,
      namingEnabled: true,
      joinBridgeMaxHops: 2,
      quotaMaxRows: 1000,
      cacheEnabled: false,
      cacheTtlSeconds: 300,
      retryMaxRounds: 4,
      intentCheckComparison: false,
      intentCheckEnabled: false,
      intentCheckGroupBy: false,
      analysisRewriteOnce: false,
      domainCheckEnabled: false,
      fanoutCheckEnabled: false,
      llmTimezone: '',
      relationSuggestMaxProbes: 200,
      intentCheckTimeGrain: true,
      intentCheckTimeRange: true,
      intentCheckTopN: true,
    } satisfies EmbeddingConfig);
  });

  it('saved parameter rows override env defaults', async () => {
    process.env.TABLE_EMBEDDING_ALPHA = '0.8';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([{ name: 'embedding.table_alpha', value: 0.2 }]) as never,
    );
    expect(cfg.tableAlpha).toBe(0.2);
  });

  it('env startup values override code defaults (upstream-named keys)', async () => {
    process.env.SEMANTIC_MAX_TABLES = '2';
    const cfg = await resolveEmbeddingConfig(makePrisma() as never);
    expect(cfg.semanticMaxTables).toBe(2);
  });

  it('the recall width and join-bridge hops are runtime parameters', async () => {
    // Keyword extraction and similarity thresholds stay deliberately NOT
    // parameters; the recall width and the bridge depth are.
    expect(EMBEDDING_PARAMETER_KEYS).not.toContain('embedding.keyword_enabled');
    expect(EMBEDDING_PARAMETER_KEYS).not.toContain(
      'metric.similarity_threshold',
    );
    expect(EMBEDDING_PARAMETER_KEYS).toContain('embedding.table_top_k');
    expect(EMBEDDING_PARAMETER_KEYS).toContain('join.bridge_max_hops');
    process.env.TABLE_EMBEDDING_TOP_K = '4';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([
        { name: 'embedding.table_top_k', value: 5 },
        { name: 'join.bridge_max_hops', value: '3' },
      ]) as never,
    );
    // saved rows beat env; unsaved keys keep the env/default layer
    expect(cfg.tableTopK).toBe(5);
    expect(cfg.joinBridgeMaxHops).toBe(3);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'join.bridge_max_hops', value: '0' }]) as never,
      ),
    ).rejects.toThrow('join.bridge_max_hops');
  });

  it('env startup values feed the new retrieval keys', async () => {
    process.env.TABLE_EMBEDDING_TOP_K = '5';
    process.env.JOIN_BRIDGE_MAX_HOPS = '3';
    const cfg = await resolveEmbeddingConfig(makePrisma() as never);
    expect(cfg.tableTopK).toBe(5);
    expect(cfg.joinBridgeMaxHops).toBe(3);
  });

  it('an invalid saved row throws instead of silently degrading', async () => {
    const rows = [{ name: 'embedding.table_alpha', value: 'banana' }];
    await expect(
      resolveEmbeddingConfig(makePrisma(rows) as never),
    ).rejects.toThrow('embedding.table_alpha');
  });

  it('clarify.* rows override env with strict parsing (boolean + positive ints)', async () => {
    process.env.CLARIFY_TABLE_THRESHOLD = '5';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([
        { name: 'clarify.enabled', value: 'false' },
        { name: 'clarify.table_threshold', value: '4' },
        { name: 'clarify.max_select', value: 2 },
      ]) as never,
    );
    expect(cfg.clarifyEnabled).toBe(false);
    // saved row (4) beats env (5)
    expect(cfg.clarifyTableThreshold).toBe(4);
    expect(cfg.clarifyMaxSelect).toBe(2);
    // unsaved → env/default stands
    expect(cfg.clarifyMaxRounds).toBe(1);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'clarify.max_rounds', value: 'zero' }]) as never,
      ),
    ).rejects.toThrow('clarify.max_rounds');
  });

  it('exposes exactly the thirty-three persisted keys', () => {
    expect(EMBEDDING_PARAMETER_KEYS).toHaveLength(33);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('embedding.')),
    ).toHaveLength(4);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('intent_check.')),
    ).toHaveLength(1);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('intent.')),
    ).toHaveLength(5);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('clarify.')),
    ).toHaveLength(4);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('semantic.')),
    ).toHaveLength(6);
    expect(
      EMBEDDING_PARAMETER_KEYS.filter(
        (k) => k.startsWith('metric.') || k.startsWith('naming.'),
      ),
    ).toHaveLength(3);
    // MetaDataImprove M7 query-cost keys
    expect(
      EMBEDDING_PARAMETER_KEYS.filter(
        (k) => k.startsWith('quota.') || k.startsWith('cache.'),
      ),
    ).toHaveLength(3);
    // M3 join-bridge depth
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('join.')),
    ).toHaveLength(1);
    // SQL retry budget
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('retry.')),
    ).toHaveLength(1);
    // relation-suggestion probe budget (semantic-layer dev plan M1)
    expect(
      EMBEDDING_PARAMETER_KEYS.filter((k) => k.startsWith('relation.')),
    ).toHaveLength(1);
  });

  it('fanout_check.enabled is boolean, saved rows beat env (semantic-layer plan M4)', async () => {
    process.env.FANOUT_CHECK_ENABLED = 'true';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([{ name: 'fanout_check.enabled', value: 'false' }]) as never,
    );
    expect(cfg.fanoutCheckEnabled).toBe(false);
    delete process.env.FANOUT_CHECK_ENABLED;
    const env = await resolveEmbeddingConfig(makePrisma() as never);
    expect(env.fanoutCheckEnabled).toBe(false);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'fanout_check.enabled', value: 'maybe' }]) as never,
      ),
    ).rejects.toThrow('fanout_check.enabled');
  });

  it('relation.suggest_max_probes is a positive integer, saved rows beat env', async () => {
    expect(parseEmbeddingParameter('relationSuggestMaxProbes', '50')).toBe(50);
    expect(() =>
      parseEmbeddingParameter('relationSuggestMaxProbes', '0'),
    ).toThrow('relation.suggest_max_probes');
    process.env.RELATION_SUGGEST_MAX_PROBES = '80';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([
        { name: 'relation.suggest_max_probes', value: '20' },
      ]) as never,
    );
    expect(cfg.relationSuggestMaxProbes).toBe(20);
    delete process.env.RELATION_SUGGEST_MAX_PROBES;
    const env = await resolveEmbeddingConfig(makePrisma() as never);
    expect(env.relationSuggestMaxProbes).toBe(200);
  });

  it('metric.*/naming.* rows override env with strict parsing', async () => {
    process.env.METRIC_MAX_DEFINITIONS = '9';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([
        { name: 'metric.enabled', value: 'false' },
        { name: 'metric.max_definitions', value: '3' },
      ]) as never,
    );
    // saved row (3) beats env (9)
    expect(cfg.metricEnabled).toBe(false);
    expect(cfg.metricMaxDefinitions).toBe(3);
    expect(cfg.namingEnabled).toBe(true);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'metric.max_definitions', value: '0' }]) as never,
      ),
    ).rejects.toThrow('metric.max_definitions');
  });

  it('semantic.enum_* rows override env with strict positive-int parsing', async () => {
    process.env.SEMANTIC_ENUM_MAX_VALUES = '20';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([
        { name: 'semantic.enum_max_values', value: '30' },
        { name: 'semantic.enum_scan_rows', value: 5000 },
      ]) as never,
    );
    // saved row (30) beats env (20); number values parse like strings
    expect(cfg.semanticEnumMaxValues).toBe(30);
    expect(cfg.semanticEnumScanRows).toBe(5000);
    // unsaved → env/default stands
    expect(cfg.semanticEnumCooldown).toBe(60);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'semantic.enum_cooldown', value: '0' }]) as never,
      ),
    ).rejects.toThrow('semantic.enum_cooldown');
  });

  it('retry.max_rounds: a saved 0 disables retries and beats env', async () => {
    process.env.RETRY_MAX_ROUNDS = '2';
    const cfg = await resolveEmbeddingConfig(
      makePrisma([{ name: 'retry.max_rounds', value: '0' }]) as never,
    );
    expect(cfg.retryMaxRounds).toBe(0);
    // unsaved → env layer
    const envCfg = await resolveEmbeddingConfig(makePrisma() as never);
    expect(envCfg.retryMaxRounds).toBe(2);
    // the env layer honours 0 too (retries off), unlike the other counts
    process.env.RETRY_MAX_ROUNDS = '0';
    expect(
      (await resolveEmbeddingConfig(makePrisma() as never)).retryMaxRounds,
    ).toBe(0);
    await expect(
      resolveEmbeddingConfig(
        makePrisma([{ name: 'retry.max_rounds', value: '-1' }]) as never,
      ),
    ).rejects.toThrow('retry.max_rounds');
  });
});

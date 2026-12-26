// ai-model e2e — Phase 10 §43/§67/§82/§89. Covers the 8 main
// /system/aimodel routes + 4 ws_mapping routes + the 401 guard. The SSE status route is exercised via a no-apiKey model so
// LlmService.resolveModel returns null → {success:false, message:'未配置...'}
// WITHOUT a network call (fast, deterministic, no LLM endpoint needed).
//
// Order-independence: every case creates the model (and bindings) it needs
// through createModel() and asserts on its own rows; afterAll deletes
// whatever is left. No case reads a model another case created.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  uniqueName,
  type ApiEnvelope,
} from './helpers/e2e-app';

interface AiModelSnake {
  id: number;
  supplier: number;
  name: string;
  model_type: number;
  base_model: string | null;
  default_model: boolean;
  has_api_key: boolean;
  api_domain: string | null;
  protocol: number;
  config: unknown;
  status: string;
  create_time: string;
  update_time: string;
  api_key?: string;
}

describe('AiModel + platform (e2e)', () => {
  let app: INestApplication<App>;
  let token: string;
  let defaultWsOid: number;
  const createdModelIds: number[] = [];

  const api = () => request(app.getHttpServer());
  /** An agent carrying the admin JWT on every verb. */
  const asAdmin = () =>
    request.agent(app.getHttpServer()).set(TOKEN_HEADER, token);

  /** POST a model with the e2e defaults; tracks the id for afterAll. */
  async function createModel(over: Record<string, unknown> = {}) {
    const res = await asAdmin()
      .post('/api/v1/system/aimodel')
      .send({
        supplier: 1,
        name: uniqueName('e2e-model'),
        modelType: 0,
        baseModel: 'qwen-plus',
        apiKey: 'sk-plaintext-e2e',
        apiDomain: 'http://127.0.0.1:39999/v1',
        protocol: 1,
        config: { temperature: 0.7 },
        status: 'active',
        ...over,
      });
    createdModelIds.push((res.body as ApiEnvelope<AiModelSnake>).data.id);
    return res;
  }
  const wsMapping = async (id: number) =>
    api()
      .get(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .set(TOKEN_HEADER, token)
      .then((res) => (res.body as ApiEnvelope<string[]>).data);

  beforeAll(async () => {
    app = await bootstrapApp();
    token = await login(app);

    // Derive the admin's default workspace oid (seeded 'default' workspace)
    // for ws_mapping + list_by_ws (which read currentUser.oid).
    const info = await api().get('/api/v1/user/info').set(TOKEN_HEADER, token);
    defaultWsOid = (info.body as ApiEnvelope<{ oid: number }>).data.oid;
  });

  afterAll(async () => {
    // Delete cascades mappings and clears the default flag.
    for (const id of createdModelIds) {
      await api()
        .delete(`/api/v1/system/aimodel/${id}`)
        .set(TOKEN_HEADER, token)
        .catch(() => undefined);
    }
    await app.close();
  });

  // ─── list / default / by_ws (specific literals before :id, §92) ────────

  it('GET /system/aimodel returns a snake_case list (no api_key, has has_api_key)', async () => {
    await createModel(); // the list must have at least one row to inspect
    const res = await api()
      .get('/api/v1/system/aimodel')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<AiModelSnake[]>;
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    const m = body.data[0];
    expect(typeof m.supplier).toBe('number');
    expect(typeof m.model_type).toBe('number');
    expect(typeof m.protocol).toBe('number');
    expect(typeof m.has_api_key).toBe('boolean');
    // list mode never leaks api_key
    expect(m.api_key).toBeUndefined();
  });

  it('GET /system/aimodel?keyword= filters by name substring', async () => {
    const created = await createModel({ name: uniqueName('e2e-keyword') });
    const name = (created.body as ApiEnvelope<AiModelSnake>).data.name;
    const hit = await api()
      .get('/api/v1/system/aimodel')
      .query({ keyword: name })
      .set(TOKEN_HEADER, token);
    expect(hit.status).toBe(200);
    expect(
      (hit.body as ApiEnvelope<AiModelSnake[]>).data.some(
        (m) => m.name === name,
      ),
    ).toBe(true);
    const miss = await api()
      .get('/api/v1/system/aimodel')
      .query({ keyword: '__no_such_model__' })
      .set(TOKEN_HEADER, token);
    expect(miss.status).toBe(200);
    expect((miss.body as ApiEnvelope<unknown[]>).data).toHaveLength(0);
  });

  it('GET /system/aimodel/list/by_ws derives oid from the JWT (no query param)', async () => {
    const res = await api()
      .get('/api/v1/system/aimodel/list/by_ws')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect(Array.isArray((res.body as ApiEnvelope<unknown[]>).data)).toBe(true);
  });

  // ─── create → get/:id (§67) → update → setDefault → ws_mapping → delete ─

  it('POST /system/aimodel creates a model (numeric supplier/protocol coerced; apiKey AES-encrypted at rest)', async () => {
    const res = await createModel();
    expect(res.status).toBe(200);
    const m = (res.body as ApiEnvelope<AiModelSnake>).data;
    expect(m.supplier).toBe(1);
    expect(m.model_type).toBe(0);
    expect(m.protocol).toBe(1);
    expect(m.has_api_key).toBe(true);
    // create response is list-mode (no api_key) — frontend re-fetches via GET /:id
    expect(m.api_key).toBeUndefined();
    expect(m.config).toEqual({ temperature: 0.7 });
  });

  it('GET /system/aimodel/:id returns the model with api_key DECRYPTED to plaintext (§67)', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    const res = await api()
      .get(`/api/v1/system/aimodel/${id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const m = (res.body as ApiEnvelope<AiModelSnake>).data;
    // §67: single-GET surfaces plaintext api_key for the edit form
    expect(m.api_key).toBe('sk-plaintext-e2e');
    expect(m.has_api_key).toBe(true);
  });

  it('GET /system/aimodel/:id 404s (plain string) for an unknown id', async () => {
    const res = await api()
      .get('/api/v1/system/aimodel/999999')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(404);
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
  });

  it('PUT /system/aimodel (body-id) updates provided fields + re-encrypts apiKey', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    const res = await asAdmin()
      .put('/api/v1/system/aimodel')
      .send({
        id,
        name: uniqueName('e2e-model-renamed'),
        apiKey: 'sk-rotated',
      });
    expect(res.status).toBe(200);
    const m = (res.body as ApiEnvelope<AiModelSnake>).data;
    expect(m.id).toBe(id);
    // re-GET to confirm the rotated key is decryptable to the new plaintext
    const get = await api()
      .get(`/api/v1/system/aimodel/${id}`)
      .set(TOKEN_HEADER, token);
    expect((get.body as ApiEnvelope<AiModelSnake>).data.api_key).toBe(
      'sk-rotated',
    );
  });

  it('PUT /system/aimodel 400s when id is missing', async () => {
    const res = await asAdmin()
      .put('/api/v1/system/aimodel')
      .send({ name: 'no-id' });
    expect(res.status).toBe(400);
  });

  it('refuses out-of-range / malformed advanced parameters and stores valid ones verbatim (MODEL-06)', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    for (const config_list of [
      [{ key: 'temperature', val: '-1' }],
      [{ key: 'temperature', val: '3' }],
      [{ key: 'max_tokens', val: '0' }],
      [{ key: 'extra_body', val: '{not json' }],
      'not rows',
    ]) {
      const bad = await asAdmin()
        .put('/api/v1/system/aimodel')
        .send({ id, config_list });
      expect(bad.status).toBe(400);
    }
    const ok = await asAdmin()
      .put('/api/v1/system/aimodel')
      .send({
        id,
        config_list: [
          { key: 'temperature', name: '温度', val: '0.3' },
          { key: 'extra_body', name: '', val: '{"a":1}' },
        ],
      });
    expect(ok.status).toBe(200);
    const get = await api()
      .get(`/api/v1/system/aimodel/${id}`)
      .set(TOKEN_HEADER, token);
    // read-back is identical to what was sent
    expect((get.body as ApiEnvelope<AiModelSnake>).data.config).toEqual([
      { key: 'temperature', name: '温度', val: '0.3' },
      { key: 'extra_body', name: '', val: '{"a":1}' },
    ]);
  });

  it('refuses a non-http api_domain (MODEL-08)', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    for (const api_domain of ['ftp://x', 'file:///etc/passwd', 'not-a-url']) {
      const bad = await asAdmin()
        .put('/api/v1/system/aimodel')
        .send({ id, api_domain });
      expect(bad.status).toBe(400);
      expect(bad.text).toContain('http');
    }
    const ok = await asAdmin()
      .put('/api/v1/system/aimodel')
      .send({ id, api_domain: 'http://127.0.0.1:3000/api/v1/' });
    expect(ok.status).toBe(200);
  });

  it('PUT /system/aimodel/default/:id sets this model as default; GET /default returns it', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    const res = await asAdmin()
      .put(`/api/v1/system/aimodel/default/${id}`)
      .send({});
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<AiModelSnake>).data.default_model).toBe(
      true,
    );
    // the default lookup answers with the model that was just promoted
    const get = await api()
      .get('/api/v1/system/aimodel/default')
      .set(TOKEN_HEADER, token);
    expect(get.status).toBe(200);
    const data = (get.body as ApiEnvelope<AiModelSnake | null>).data;
    expect(data).not.toBeNull();
    expect(data?.id).toBe(id);
  });

  // ─── SSE status (no-apiKey path → resolveModel null → no network call) ─

  it('POST /system/aimodel/status streams an SSE error frame for a model with no apiKey (no network)', async () => {
    // Create a no-apiKey model so LlmService.resolveModel returns null →
    // {success:false, message:'未配置...'} without any HTTP call.
    const created = await createModel({
      apiKey: undefined,
      name: uniqueName('e2e-nokey'),
    });
    const noKeyId = (created.body as ApiEnvelope<AiModelSnake>).data.id;

    const res = await asAdmin()
      .post('/api/v1/system/aimodel/status')
      .send({ id: noKeyId });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // one data: frame carrying an error key (frontend reads data.error)
    expect(res.text).toContain('data:');
    expect(res.text).toContain('error');
  });

  it('POST /system/aimodel/status 404s (plain string) for an unknown id (before stream opens)', async () => {
    const res = await asAdmin()
      .post('/api/v1/system/aimodel/status')
      .send({ id: 999999 });
    expect(res.status).toBe(404);
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
  });

  // ─── ws_mapping (model↔workspace binding, §100 bulk string[]) ───────────

  // Frontend sends `string[]` of oid-as-string for POST/PUT/DELETE and reads
  // GET as `string[]` (AuthorizedWorkspaceDialogForModel.vue:187 uses
  // `.includes(`${ele.id}`)` — SameValueZero, requires string elements;
  // ForModelAdd.vue:186 + Draw.vue:261/288 send `string[]`).

  it('POST /system/aimodel/:id/ws_mapping bulk-adds bindings (string[])', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    expect(await wsMapping(id)).toEqual([]); // nothing bound on a fresh model
    const res = await asAdmin()
      .post(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    expect(await wsMapping(id)).toEqual([String(defaultWsOid)]);
  });

  it('GET /system/aimodel/:id/ws_mapping lists as string[] of oid', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    await asAdmin()
      .post(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    const res = await api()
      .get(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<string[]>).data;
    expect(Array.isArray(data)).toBe(true);
    // Must be string elements (frontend .includes(`${id}`) is SameValueZero).
    expect(data.some((oid) => oid === String(defaultWsOid))).toBe(true);
  });

  it('PUT /system/aimodel/:id/ws_mapping bulk-replaces with empty (wipes)', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    await asAdmin()
      .post(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    expect(await wsMapping(id)).toEqual([String(defaultWsOid)]);
    const res = await asAdmin()
      .put(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([]); // replace entire set with nothing → wipe
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify wipe semantics: GET now empty.
    expect(await wsMapping(id)).toEqual([]);
  });

  it('DELETE /system/aimodel/:id/ws_mapping bulk-removes (string[])', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    await asAdmin()
      .post(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    const res = await asAdmin()
      .delete(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify removal: GET empty.
    expect(await wsMapping(id)).toEqual([]);
  });

  // ─── DELETE + 401 guard ────────────────────────────────────────────────

  it('DELETE /system/aimodel/:id removes the model (cascade drops mappings)', async () => {
    const { id } = (await createModel()).body.data as AiModelSnake;
    await asAdmin()
      .post(`/api/v1/system/aimodel/${id}/ws_mapping`)
      .send([String(defaultWsOid)]);
    const res = await api()
      .delete(`/api/v1/system/aimodel/${id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // confirm it's gone
    const get = await api()
      .get(`/api/v1/system/aimodel/${id}`)
      .set(TOKEN_HEADER, token);
    expect(get.status).toBe(404);
  });

  it('rejects unauthenticated GET /system/aimodel with 401', async () => {
    const res = await api().get('/api/v1/system/aimodel');
    expect(res.status).toBe(401);
  });
});

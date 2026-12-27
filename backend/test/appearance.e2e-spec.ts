// Appearance admin e2e — POST /system/appearance (multipart KV + images),
// public GET /system/appearance/ui, public picture streaming, and image reset.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from './../src/database/prisma.service';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';

interface Pair {
  pkey: string;
  pval: string;
}

// 1x1 transparent PNG (the file service validates extension/size only).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
  'base64',
);

describe('Appearance /system/appearance (e2e)', () => {
  let app: INestApplication<App>;
  let token: string;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await bootstrapApp();
    token = await login(app);
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await prisma.systemVariable.deleteMany({ where: { type: 'appearance' } });
    await app.close();
  });

  it('saves KV rows + an uploaded image, then serves them publicly', async () => {
    const data = [
      { pkey: 'name', pval: 'QueryPrism E2E', ptype: 'str', sort: 1 },
      { pkey: 'themeColor', pval: 'blue', ptype: 'str', sort: 1 },
    ];
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/appearance')
      .set(TOKEN_HEADER, token)
      .field('data', JSON.stringify(data))
      .attach('files', PNG, 'logo.png,web');
    expect(saved.status).toBe(200);
    // The frontend treats a falsy response as success (and refreshes).
    expect((saved.body as ApiEnvelope).data).toBeNull();

    const ui = await request(app.getHttpServer()).get(
      '/api/v1/system/appearance/ui',
    );
    expect(ui.status).toBe(200);
    const pairs = (ui.body as ApiEnvelope<Pair[]>).data;
    expect(pairs.find((p) => p.pkey === 'name')?.pval).toBe('QueryPrism E2E');
    expect(pairs.find((p) => p.pkey === 'themeColor')?.pval).toBe('blue');
    const webId = pairs.find((p) => p.pkey === 'web')?.pval ?? '';
    expect(webId).toMatch(/^[a-f0-9]{32}\.png$/);

    const picture = await request(app.getHttpServer()).get(
      `/api/v1/system/appearance/picture/${webId}`,
    );
    expect(picture.status).toBe(200);
    expect(picture.headers['content-type']).toMatch(/image\/png/);
    expect(picture.headers['x-content-type-options']).toBe('nosniff');
    expect(picture.headers['content-security-policy']).toBeUndefined();
  });

  // APPEARANCE-SVGXSS: the upload admits SVG (the only type that can carry
  // script) and served it as image/svg+xml with no policy — the PUBLIC url
  // ran the script on the API origin when opened directly.
  it('serves a stored SVG sandboxed so its script cannot run when navigated to', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">' +
        '<script>alert(document.domain)</script></svg>',
    );
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/appearance')
      .set(TOKEN_HEADER, token)
      .field(
        'data',
        JSON.stringify([{ pkey: 'name', pval: 'svg', ptype: 'str', sort: 1 }]),
      )
      .attach('files', svg, 'logo.svg,web');
    expect(saved.status).toBe(200);
    const ui = await request(app.getHttpServer()).get(
      '/api/v1/system/appearance/ui',
    );
    const webId =
      (ui.body as ApiEnvelope<Pair[]>).data.find((p) => p.pkey === 'web')
        ?.pval ?? '';
    expect(webId).toMatch(/^[a-f0-9]{32}\.svg$/);

    const picture = await request(app.getHttpServer()).get(
      `/api/v1/system/appearance/picture/${webId}`,
    );
    expect(picture.status).toBe(200);
    // still an SVG for <img> — the file is streamed as stored
    expect(picture.headers['content-type']).toMatch(/image\/svg\+xml/);
    // superagent leaves an image/* body as a Buffer
    expect(Buffer.from(picture.body).toString()).toContain(
      '<script>alert(document.domain)</script>',
    );
    // …but a direct navigation gets the sandbox policy: no scripts, opaque origin
    expect(picture.headers['content-security-policy']).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    );
    expect(picture.headers['x-content-type-options']).toBe('nosniff');
  });

  it('resetting an image field deletes the old file', async () => {
    const ui = await request(app.getHttpServer()).get(
      '/api/v1/system/appearance/ui',
    );
    const oldWeb = (ui.body as ApiEnvelope<Pair[]>).data.find(
      (p) => p.pkey === 'web',
    )?.pval;
    expect(oldWeb).toBeTruthy();

    const reset = await request(app.getHttpServer())
      .post('/api/v1/system/appearance')
      .set(TOKEN_HEADER, token)
      .field(
        'data',
        JSON.stringify([{ pkey: 'web', pval: '', ptype: 'file', sort: 1 }]),
      );
    expect(reset.status).toBe(200);

    const picture = await request(app.getHttpServer()).get(
      `/api/v1/system/appearance/picture/${oldWeb}`,
    );
    expect(picture.status).toBe(404);
  });
});

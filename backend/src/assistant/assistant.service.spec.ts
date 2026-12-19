// AssistantService unit tests: oid-scoped admin CRUD (snake_case wire shape,
// §108) + AES-encrypted appSecret (plaintext NOT returned for type 0/1) +
// public findByAppId/getInfo (Phase 8/11 preserved) + listAllowedOrigins 60s
// cache (splits delimited domain string into individual origins) with
// mutation invalidation. Prisma + ConfigService are mocked; the workspace oid
// comes from running calls inside the real RequestContext AsyncLocalStorage.
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { requestContextStorage } from '../common/context/request-context';
import { runAs as withUser } from '../testing/request-context';
import { AssistantFileService } from './assistant-file.service';
import { AssistantService } from './assistant.service';
import { encrypt } from '../common/utils/aes';
import type { Assistant } from '@prisma/client';
import { configFrom } from '../testing/config-mock';

const AES_KEY = 'test-aes-key-32-bytes-min-length!!';

type MockPrisma = {
  assistant: {
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    deleteMany: jest.Mock;
    findFirst: jest.Mock;
    findUnique: jest.Mock;
    findMany: jest.Mock;
    count: jest.Mock;
  };
};

type MockConfig = { get: jest.Mock };

function makeService(
  prisma: MockPrisma,
  config: MockConfig,
  fileService?: MockFileService,
) {
  return new AssistantService(
    prisma as unknown as never,
    config as unknown as never,
    fileService ?? makeFileService(),
  );
}

type MockFileService = {
  splitFilenameAndFlag: jest.Mock;
  checkFile: jest.Mock;
  upload: jest.Mock;
  pathFor: jest.Mock;
  exists: jest.Mock;
  delete: jest.Mock;
};

/** Build a mock AssistantFileService. `split`/`uploadId` seed the happy path;
 *  `checkThrows` makes checkFile throw (to assert BadRequest propagation). */
function makeFileService(opts?: {
  split?: { fileName: string; flagName: string };
  uploadId?: string;
  checkThrows?: boolean;
}): MockFileService {
  return {
    splitFilenameAndFlag: jest
      .fn()
      .mockReturnValue(
        opts?.split ?? { fileName: 'logo.png', flagName: 'logo' },
      ),
    checkFile: opts?.checkThrows
      ? jest.fn().mockImplementation(() => {
          throw new BadRequestException('文件类型不支持');
        })
      : jest.fn(),
    upload: jest.fn().mockResolvedValue(opts?.uploadId ?? 'NEW.png'),
    pathFor: jest.fn().mockReturnValue('/tmp/x'),
    exists: jest.fn().mockResolvedValue(true),
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

function ast(
  partial: Partial<Assistant> & { id: number; name: string; type: number },
): Assistant {
  return {
    oid: 1,
    description: null,
    domain: null,
    configuration: null,
    appId: 'app-' + partial.id,
    appSecret: 'enc-secret',
    enableCustomModel: false,
    customModel: null,
    picture: null,
    ui: null,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  };
}

function makePrisma(): MockPrisma {
  return {
    assistant: {
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };
}

function makeConfig(): MockConfig {
  return configFrom({ 'aes.key': AES_KEY });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('AssistantService', () => {
  let prisma: MockPrisma;
  let config: MockConfig;

  beforeEach(() => {
    prisma = makePrisma();
    config = makeConfig();
  });

  // --- admin list -------------------------------------------------------

  describe('list', () => {
    it('is oid-scoped, excludes type==4 (embedded), ordered name+create_time', async () => {
      prisma.assistant.findMany.mockResolvedValue([
        ast({ id: 1, name: 'a', type: 0 }),
      ]);
      const out = await withUser(1, () => makeService(prisma, config).list());
      expect(prisma.assistant.findMany).toHaveBeenCalledWith({
        where: { oid: 1, type: { not: 4 } },
        orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
      });
      expect(out).toHaveLength(1);
      // raw rows returned — controller maps via snake-mapper
      expect(out[0].appSecret).toBe('enc-secret');
    });
  });

  describe('listAdvancedApplications', () => {
    it('filters type==1 only, oid-scoped, ordered name+create_time', async () => {
      prisma.assistant.findMany.mockResolvedValue([
        ast({ id: 7, name: 'adv', type: 1 }),
      ]);
      const out = await withUser(1, () =>
        makeService(prisma, config).listAdvancedApplications(),
      );
      expect(prisma.assistant.findMany).toHaveBeenCalledWith({
        where: { oid: 1, type: 1 },
        orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
      });
      expect(out[0].id).toBe(7);
    });
  });

  // --- admin create -----------------------------------------------------

  describe('create', () => {
    it('takes oid from context, generates appId (uuid) + AES-encrypted appSecret, stores snake-body fields, returns raw row (no plaintext secret)', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 5, name: 'demo', type: 0 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).create({
          name: 'demo',
          type: 0,
          description: 'a helper',
          domain: 'https://x.example.com',
          configuration: '{"oid":1,"public_list":[1,2]}',
          enable_custom_model: true,
          custom_model: 'gpt-4o',
        }),
      );
      // raw row returned (controller maps; appSecret stays internal)
      expect(out.id).toBe(5);
      expect(out.appSecret).toBe('enc-secret');
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg.oid).toBe(1);
      expect(arg.name).toBe('demo');
      expect(arg.type).toBe(0);
      expect(arg.description).toBe('a helper');
      expect(arg.domain).toBe('https://x.example.com');
      // configuration parsed from JSON STRING → object
      expect(arg.configuration).toEqual({ oid: 1, public_list: [1, 2] });
      expect(arg.enableCustomModel).toBe(true);
      expect(arg.customModel).toBe('gpt-4o');
      expect(arg.appId).toMatch(UUID_RE);
      // appSecret is AES-encrypted (not plaintext) — a non-UUID opaque blob
      expect(typeof arg.appSecret).toBe('string');
      expect(arg.appSecret).not.toMatch(UUID_RE);
    });

    it('skips optional fields when absent (partial create)', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 6, name: 'bare', type: 0 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).create({ name: 'bare', type: 0 }),
      );
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg).not.toHaveProperty('description');
      expect(arg).not.toHaveProperty('domain');
      expect(arg).not.toHaveProperty('configuration');
      expect(arg).not.toHaveProperty('customModel');
    });
  });

  // --- admin update -----------------------------------------------------

  describe('update', () => {
    it('takes id IN THE BODY (not path), verifies ownership, updates snake fields', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 9, name: 'old', type: 0 }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 9, name: 'new', type: 1 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).update({
          id: 9,
          name: 'new',
          type: 1,
          description: 'updated',
          domain: 'http://a.com;http://b.com',
          configuration: '{"auto_ds":true}',
          enable_custom_model: false,
          custom_model: 5,
          status: 'active',
        }),
      );
      expect(out.name).toBe('new');
      // ownership check used findFirst with {id, oid}
      expect(prisma.assistant.findFirst).toHaveBeenCalledWith({
        where: { id: 9, oid: 1 },
      });
      const arg = prisma.assistant.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 9 });
      expect(arg.data.name).toBe('new');
      expect(arg.data.type).toBe(1);
      expect(arg.data.description).toBe('updated');
      expect(arg.data.domain).toBe('http://a.com;http://b.com');
      expect(arg.data.configuration).toEqual({ auto_ds: true });
      expect(arg.data.enableCustomModel).toBe(false);
      expect(arg.data.customModel).toBe(5);
      expect(arg.data.status).toBe('active');
    });

    it('throws BadRequest when id is missing from body', async () => {
      await expect(
        withUser(1, () =>
          makeService(prisma, config).update({ name: 'x', type: 0 }),
        ),
      ).rejects.toThrow(/id|缺少/); // tr('common.id_is_required')
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('throws NotFound when oid does not match (ownership)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(null);
      await expect(
        withUser(1, () =>
          makeService(prisma, config).update({ id: 999, name: 'x' }),
        ),
      ).rejects.toThrow(/不存在/);
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('parses configuration JSON string; null domain clears; empty configuration skipped', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 8, name: 'x', type: 0 }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 8, name: 'x', type: 0 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).update({
          id: 8,
          domain: null,
          configuration: '',
        }),
      );
      const arg = prisma.assistant.update.mock.calls[0][0].data;
      expect(arg.domain).toBeNull();
      expect(arg).not.toHaveProperty('configuration');
    });
  });

  // --- admin remove -----------------------------------------------------

  describe('updateUi (§A)', () => {
    const file = (name: string, buf = Buffer.from('x')) =>
      ({
        originalname: name,
        buffer: buf,
        size: buf.byteLength,
      }) as Express.Multer.File;

    it('uploads a logo file, deletes the prior file_id, merges schema attrs', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({
          id: 5,
          name: 'A',
          type: 0,
          configuration: { logo: 'OLD.png', theme: 'red' },
        }),
      );
      prisma.assistant.findUnique.mockResolvedValue(
        ast({
          id: 5,
          name: 'A',
          type: 0,
          configuration: { logo: 'OLD.png', theme: 'red' },
        }),
      );
      const updated = ast({ id: 5, name: 'A', type: 0 });
      prisma.assistant.update.mockResolvedValue(updated);

      const fileMock = makeFileService({ uploadId: 'NEW.png' });
      const f = file('logo.png,logo');
      const row = await withUser(1, () =>
        makeService(prisma, config, fileMock).updateUi(
          { id: 5, theme: 'blue' },
          [f],
        ),
      );

      // file routed via the comma-split flag; validated + uploaded under its
      // REAL name (the ",flag" suffix stays out of the extension); old deleted
      const realName = { ...f, originalname: 'logo.png' };
      expect(fileMock.splitFilenameAndFlag).toHaveBeenCalledWith(
        'logo.png,logo',
      );
      expect(fileMock.checkFile).toHaveBeenCalledWith(realName);
      expect(fileMock.upload).toHaveBeenCalledWith(realName);
      expect(fileMock.delete).toHaveBeenCalledWith('OLD.png');
      // persisted configuration merges the new logo file_id + the theme attr
      expect(prisma.assistant.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { configuration: { logo: 'NEW.png', theme: 'blue' } },
      });
      expect(row).toBe(updated);
    });

    it('deletes the prior file only after the commit; a failed write keeps it and drops the upload', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0, configuration: { logo: 'OLD.png' } }),
      );
      const stored = () =>
        ast({ id: 5, name: 'A', type: 0, configuration: { logo: 'OLD.png' } });
      // fresh objects per call: the service merges into the row's configuration
      prisma.assistant.findUnique.mockResolvedValueOnce(stored());
      prisma.assistant.update.mockRejectedValue(new Error('db down'));
      const fileMock = makeFileService({ uploadId: 'NEW.png' });
      await expect(
        withUser(1, () =>
          makeService(prisma, config, fileMock).updateUi({ id: 5 }, [
            file('logo.png,logo'),
          ]),
        ),
      ).rejects.toThrow('db down');
      // the DB still points at OLD.png — only the orphaned upload goes away
      expect(fileMock.delete).toHaveBeenCalledTimes(1);
      expect(fileMock.delete).toHaveBeenCalledWith('NEW.png');

      // success path: the old file is deleted AFTER the configuration write
      prisma.assistant.findUnique.mockResolvedValueOnce(stored());
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0 }),
      );
      const fileMock2 = makeFileService({ uploadId: 'NEW2.png' });
      await withUser(1, () =>
        makeService(prisma, config, fileMock2).updateUi({ id: 5 }, [
          file('logo.png,logo'),
        ]),
      );
      expect(fileMock2.delete).toHaveBeenCalledWith('OLD.png');
      expect(prisma.assistant.update.mock.invocationCallOrder[1]).toBeLessThan(
        fileMock2.delete.mock.invocationCallOrder[0],
      );
    });

    it('stores an upload through the REAL file service: the ",flag" suffix is not part of the extension', async () => {
      // The frontend names every upload "<name>,<flag>" (SetUi.vue). The
      // suffix used to reach extname(), so ".png,logo" failed the allow-list
      // and no logo could ever be uploaded.
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qp-assistant-ui-'));
      try {
        const realFiles = new AssistantFileService({
          get: () => dir,
        } as unknown as ConfigService);
        prisma.assistant.findFirst.mockResolvedValue(
          ast({ id: 5, name: 'A', type: 0, configuration: {} }),
        );
        prisma.assistant.findUnique.mockResolvedValue(
          ast({ id: 5, name: 'A', type: 0, configuration: {} }),
        );
        prisma.assistant.update.mockResolvedValue(
          ast({ id: 5, name: 'A', type: 0 }),
        );
        await withUser(1, () =>
          makeService(
            prisma,
            config,
            realFiles as unknown as MockFileService,
          ).updateUi({ id: 5 }, [
            file('logo.png,logo', Buffer.from('png-bytes')),
          ]),
        );
        const stored = (
          prisma.assistant.update.mock.calls[0][0] as {
            data: { configuration: { logo: string } };
          }
        ).data.configuration.logo;
        expect(stored).toMatch(/^[0-9a-f]{16}\.png$/);
        await expect(fs.readFile(path.join(dir, stored), 'utf8')).resolves.toBe(
          'png-bytes',
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('clears an existing logo when the schema does not resend it', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({
          id: 5,
          name: 'A',
          type: 0,
          configuration: { logo: 'OLD.png', theme: 'red' },
        }),
      );
      prisma.assistant.findUnique.mockResolvedValue(
        ast({
          id: 5,
          name: 'A',
          type: 0,
          configuration: { logo: 'OLD.png', theme: 'red' },
        }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0 }),
      );

      await withUser(1, () =>
        makeService(prisma, config, makeFileService({})).updateUi(
          { id: 5, theme: 'red' }, // no logo, no files
          [],
        ),
      );

      const arg = prisma.assistant.update.mock.calls[0][0].data;
      // logo nulled (the client didn't resend it) + theme carried through
      expect(arg.configuration).toEqual({ logo: null, theme: 'red' });
    });

    it('rejects an unsupported file flag', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0, configuration: {} }),
      );
      prisma.assistant.findUnique.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0, configuration: {} }),
      );
      await expect(
        withUser(1, () =>
          makeService(
            prisma,
            config,
            makeFileService({
              split: { fileName: 'x.gif', flagName: 'avatar' },
            }),
          ).updateUi({ id: 5 }, [file('x.gif,avatar')]),
        ),
      ).rejects.toThrow(BadRequestException);
      // prisma never written (validation preempts the update)
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('propagates a checkFile rejection as BadRequest (before any update)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0, configuration: {} }),
      );
      prisma.assistant.findUnique.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0, configuration: {} }),
      );
      await expect(
        withUser(1, () =>
          makeService(
            prisma,
            config,
            makeFileService({
              split: { fileName: 'x.gif', flagName: 'logo' },
              checkThrows: true,
            }),
          ).updateUi({ id: 5 }, [file('x.gif,logo')]),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('400s when id is missing', async () => {
      await expect(
        withUser(1, () => makeService(prisma, config).updateUi({}, [])),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('remove', () => {
    it('deletes after oid-scoped existence check, returns {success:true}', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 3, name: 'gone', type: 0 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).remove(3),
      );
      expect(out).toEqual({ success: true });
      expect(prisma.assistant.findFirst).toHaveBeenCalledWith({
        where: { id: 3, oid: 1 },
      });
      expect(prisma.assistant.delete).toHaveBeenCalledWith({
        where: { id: 3 },
      });
    });

    it('throws NotFound when missing', async () => {
      prisma.assistant.findFirst.mockResolvedValue(null);
      await expect(
        withUser(1, () => makeService(prisma, config).remove(404)),
      ).rejects.toThrow(/不存在/);
      expect(prisma.assistant.delete).not.toHaveBeenCalled();
    });
  });

  // --- embedded admin (type==4, /system/embedded, §109) ----------------

  describe('listEmbedded', () => {
    it('filters type==4 oid-scoped, paginates (1-indexed), keyword name-contains, returns {items, total}', async () => {
      prisma.assistant.findMany.mockResolvedValue([
        ast({ id: 11, name: 'embed-a', type: 4 }),
      ]);
      prisma.assistant.count.mockResolvedValue(1);
      const out = await withUser(1, () =>
        makeService(prisma, config).listEmbedded(1, 10, 'embed'),
      );
      expect(out).toEqual({
        items: [expect.objectContaining({ id: 11, type: 4 })],
        total: 1,
      });
      expect(prisma.assistant.findMany).toHaveBeenCalledWith({
        where: {
          oid: 1,
          type: 4,
          name: { contains: 'embed', mode: 'insensitive' },
        },
        skip: 0,
        take: 10,
        orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
      });
      expect(prisma.assistant.count).toHaveBeenCalledWith({
        where: {
          oid: 1,
          type: 4,
          name: { contains: 'embed', mode: 'insensitive' },
        },
      });
    });

    it('skip = (pageNum-1)*pageSize for page 2; no keyword → name filter absent', async () => {
      prisma.assistant.findMany.mockResolvedValue([]);
      prisma.assistant.count.mockResolvedValue(15);
      await withUser(1, () => makeService(prisma, config).listEmbedded(2, 10));
      expect(prisma.assistant.findMany.mock.calls[0][0].skip).toBe(10);
      expect(
        prisma.assistant.findMany.mock.calls[0][0].where,
      ).not.toHaveProperty('name');
    });
  });

  describe('createEmbedded', () => {
    it('forces type==4, generates appId (uuid) + AES-encrypted appSecret, parses snake-body fields', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 12, name: 'embed-new', type: 4 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).createEmbedded({
          name: 'embed-new',
          domain: 'https://embed.example.com',
          configuration: '{"oid":1,"theme":"dark"}',
          description: 'an embedded app',
        }),
      );
      expect(out.id).toBe(12);
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg.oid).toBe(1);
      expect(arg.name).toBe('embed-new');
      expect(arg.type).toBe(4); // forced — body.type is absent, but type is 4
      expect(arg.appId).toMatch(UUID_RE);
      expect(arg.domain).toBe('https://embed.example.com');
      expect(arg.description).toBe('an embedded app');
      expect(arg.configuration).toEqual({ oid: 1, theme: 'dark' });
      // appSecret AES-encrypted (not plaintext, not a UUID)
      expect(typeof arg.appSecret).toBe('string');
      expect(arg.appSecret).not.toMatch(UUID_RE);
    });
  });

  describe('updateEmbedded', () => {
    it('takes id-in-body, ownership verified, type is IGNORED (immutable)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 14, name: 'old', type: 4 }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 14, name: 'new', type: 4 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).updateEmbedded({
          id: 14,
          name: 'new',
          type: 0, // body.type present — must be ignored (route is type-4-only)
          domain: 'https://new.example.com',
          configuration: '{"oid":1,"theme":"light"}',
        }),
      );
      expect(out.name).toBe('new');
      expect(prisma.assistant.findFirst).toHaveBeenCalledWith({
        where: { id: 14, oid: 1 },
      });
      const arg = prisma.assistant.update.mock.calls[0][0].data;
      expect(arg.name).toBe('new');
      expect(arg.domain).toBe('https://new.example.com');
      expect(arg.configuration).toEqual({ oid: 1, theme: 'light' });
      // type is immutable on the embedded route — never in update data
      expect(arg).not.toHaveProperty('type');
      expect(arg).not.toHaveProperty('description');
    });

    it('throws BadRequest when id missing from body', async () => {
      await expect(
        withUser(1, () =>
          makeService(prisma, config).updateEmbedded({ name: 'x' }),
        ),
      ).rejects.toThrow(/id|缺少/); // tr('common.id_is_required')
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('throws NotFound when oid mismatch (ownership)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(null);
      await expect(
        withUser(1, () =>
          makeService(prisma, config).updateEmbedded({ id: 999, name: 'x' }),
        ),
      ).rejects.toThrow(/不存在/);
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });
  });

  describe('removeEmbedded', () => {
    it('batch deleteMany oid-scoped, returns {success:true}', async () => {
      const out = await withUser(1, () =>
        makeService(prisma, config).removeEmbedded([1, 2, 3]),
      );
      expect(out).toEqual({ success: true });
      expect(prisma.assistant.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2, 3] }, oid: 1 },
      });
    });

    it('empty array still calls deleteMany (no-op: no rows match)', async () => {
      const out = await withUser(1, () =>
        makeService(prisma, config).removeEmbedded([]),
      );
      expect(out).toEqual({ success: true });
      expect(prisma.assistant.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [] }, oid: 1 },
      });
    });
  });

  describe('rotateSecret', () => {
    it('ownership check, AES-encrypts a new secret, stores; returns {success:true}', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 20, name: 'x', type: 4, appSecret: 'old-enc' }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).rotateSecret(20),
      );
      expect(out).toEqual({ success: true });
      expect(prisma.assistant.findFirst).toHaveBeenCalledWith({
        where: { id: 20, oid: 1 },
      });
      const arg = prisma.assistant.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 20 });
      expect(arg.data.appSecret).not.toBe('old-enc'); // changed
      expect(typeof arg.data.appSecret).toBe('string');
    });

    it('throws NotFound when oid mismatch', async () => {
      prisma.assistant.findFirst.mockResolvedValue(null);
      await expect(
        withUser(1, () => makeService(prisma, config).rotateSecret(404)),
      ).rejects.toThrow(/不存在/);
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });
  });

  describe('decryptAppSecret', () => {
    it('round-trips an AES-encrypted plaintext (encrypt → decryptAppSecret → plaintext)', () => {
      const svc = makeService(prisma, config);
      const plain =
        'a-real-plaintext-secret-64-hex-chars-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const ciphertext = encrypt(plain, AES_KEY);
      // sanity: ciphertext is not the plaintext (actually encrypted)
      expect(ciphertext).not.toBe(plain);
      expect(svc.decryptAppSecret(ciphertext)).toBe(plain);
    });
  });

  // --- public (preserved Phase 8/11) ------------------------------------

  describe('findByAppId (public)', () => {
    it('no oid scope, only active, returns safe (appSecret stripped) + 404 when missing', async () => {
      prisma.assistant.findFirst.mockResolvedValue(null);
      await expect(
        withUser(1, () => makeService(prisma, config).findByAppId('nope')),
      ).rejects.toThrow(/不存在或已下线/);
      expect(prisma.assistant.findFirst).toHaveBeenCalledWith({
        where: { appId: 'nope', status: 'active' },
      });
    });

    it('returns safe assistant (no appSecret) on hit', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 2, name: 'pub', type: 0 }),
      );
      const out = await withUser(1, () =>
        makeService(prisma, config).findByAppId('app-2'),
      );
      expect(out.id).toBe(2);
      expect(out).not.toHaveProperty('appSecret');
    });
  });

  describe('getInfo (public projection)', () => {
    it('returns render-relevant fields only (no id/appId/status/oid)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 2, name: 'pub', type: 0, configuration: { oid: 1 } }),
      );
      const info = await withUser(1, () =>
        makeService(prisma, config).getInfo('app-2'),
      );
      expect(info.name).toBe('pub');
      expect(info.type).toBe(0);
      expect(info.configuration).toEqual({ oid: 1 });
      expect(info).not.toHaveProperty('id');
      expect(info).not.toHaveProperty('appId');
      expect(info).not.toHaveProperty('status');
      expect(info).not.toHaveProperty('oid');
      expect(info).not.toHaveProperty('appSecret');
    });
  });

  // --- dynamic CORS source (preserved + domain-split improvement) -------

  describe('listAllowedOrigins (CORS cache)', () => {
    it('queries distinct active domains and splits delimited string into individual origins', async () => {
      prisma.assistant.findMany.mockResolvedValue([
        { domain: 'http://a.com,http://b.com' },
        { domain: 'http://c.com' },
        { domain: ' http://d.com ; http://e.com ' },
      ]);
      const out = await withUser(1, () =>
        makeService(prisma, config).listAllowedOrigins(),
      );
      // each published host allowed independently (§108 improvement over
      // Phase 8 which returned the raw delimited string — broken for multi-domain)
      expect(out.sort()).toEqual(
        [
          'http://a.com',
          'http://b.com',
          'http://c.com',
          'http://d.com',
          'http://e.com',
        ].sort(),
      );
      expect(prisma.assistant.findMany).toHaveBeenCalledWith({
        where: { domain: { not: null }, status: 'active' },
        select: { domain: true },
      });
    });

    it('caches for 60s (second read does not re-query)', async () => {
      prisma.assistant.findMany.mockResolvedValue([{ domain: 'http://x.com' }]);
      const svc = makeService(prisma, config);
      await withUser(1, () => svc.listAllowedOrigins());
      await withUser(1, () => svc.listAllowedOrigins());
      expect(prisma.assistant.findMany).toHaveBeenCalledTimes(1);
    });

    it('mutations invalidate the cache (next read re-queries)', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 1, name: 'x', type: 0 }),
      );
      prisma.assistant.findMany.mockResolvedValue([{ domain: 'http://x.com' }]);
      const svc = makeService(prisma, config);
      await withUser(1, () => svc.listAllowedOrigins());
      await withUser(1, () => svc.remove(1));
      await withUser(1, () => svc.listAllowedOrigins());
      expect(prisma.assistant.findMany).toHaveBeenCalledTimes(2);
    });

    it('isOriginAllowed returns true for a published origin, false otherwise', async () => {
      prisma.assistant.findMany.mockResolvedValue([{ domain: 'http://x.com' }]);
      const svc = makeService(prisma, config);
      await expect(
        withUser(1, () => svc.isOriginAllowed('http://x.com')),
      ).resolves.toBe(true);
      await expect(
        withUser(1, () => svc.isOriginAllowed('http://evil.com')),
      ).resolves.toBe(false);
    });

    it('isOriginAllowed fails closed when the lookup throws', async () => {
      prisma.assistant.findMany.mockRejectedValue(new Error('db down'));
      const svc = makeService(prisma, config);
      await expect(
        withUser(1, () => svc.isOriginAllowed('http://x.com')),
      ).resolves.toBe(false);
    });
  });

  // --- appended branch-sweep tests ---------------------------------------

  describe('create/update optional-field arms', () => {
    it('create stores status, keeps unparsable/non-string configuration out', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 30, name: 'a', type: 0 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).create({
          name: 'a',
          type: 0,
          status: 'inactive',
          configuration: 'not-json',
        }),
      );
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg.status).toBe('inactive');
      expect(arg).not.toHaveProperty('configuration');

      await withUser(1, () =>
        makeService(prisma, config).create({
          name: 'b',
          type: 0,
          // ValidationPipe passthrough body: a non-string value flows through
          // parseJsonString's fallthrough arm untouched
          configuration: 5 as never,
        }),
      );
      expect(prisma.assistant.create.mock.calls[1][0].data.configuration).toBe(
        5,
      );
    });

    it('update omits domain/configuration when the body leaves them out', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 31, name: 'x', type: 0 }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 31, name: 'x', type: 0 }),
      );
      await withUser(1, () => makeService(prisma, config).update({ id: 31 }));
      const arg = prisma.assistant.update.mock.calls[0][0].data;
      expect(arg).not.toHaveProperty('domain');
      expect(arg).not.toHaveProperty('configuration');
    });
  });

  describe('updateUi edges', () => {
    const file = (name: string) =>
      ({ originalname: name, buffer: Buffer.from('x') }) as Express.Multer.File;

    it('404s when the row vanishes between the ownership check and the read', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 5, name: 'A', type: 0 }),
      );
      prisma.assistant.findUnique.mockResolvedValue(null);
      await expect(
        withUser(1, () => makeService(prisma, config).updateUi({ id: 5 }, [])),
      ).rejects.toThrow(/不存在/);
      expect(prisma.assistant.update).not.toHaveBeenCalled();
    });

    it('starts from an empty config when none is stored and uploads replace nothing', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 6, name: 'B', type: 0, configuration: null }),
      );
      prisma.assistant.findUnique.mockResolvedValue(
        ast({ id: 6, name: 'B', type: 0, configuration: null }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 6, name: 'B', type: 0 }),
      );
      const fileMock = makeFileService({ uploadId: 'FIRST.png' });
      await withUser(1, () =>
        makeService(prisma, config, fileMock).updateUi(
          { id: 6, theme: 'dark', welcome: null },
          [file('logo.png,logo')],
        ),
      );
      // no prior file to delete; null schema attr dropped (exclude-none)
      expect(fileMock.delete).not.toHaveBeenCalled();
      expect(prisma.assistant.update).toHaveBeenCalledWith({
        where: { id: 6 },
        data: { configuration: { logo: 'FIRST.png', theme: 'dark' } },
      });
    });
  });

  describe('createEmbedded / updateEmbedded optional-field arms', () => {
    it('bare embedded create skips every optional field', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 40, name: 'e', type: 4 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).createEmbedded({ name: 'e' }),
      );
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg).not.toHaveProperty('description');
      expect(arg).not.toHaveProperty('domain');
      expect(arg).not.toHaveProperty('configuration');
      expect(arg).not.toHaveProperty('enableCustomModel');
      expect(arg).not.toHaveProperty('customModel');
    });

    it('embedded create stores every optional field (invalid configuration skipped)', async () => {
      prisma.assistant.create.mockResolvedValue(
        ast({ id: 41, name: 'e2', type: 4 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).createEmbedded({
          name: 'e2',
          description: 'd',
          domain: 'https://e.example.com',
          configuration: '}{',
          enable_custom_model: true,
          custom_model: { provider: 'x' },
        }),
      );
      const arg = prisma.assistant.create.mock.calls[0][0].data;
      expect(arg.description).toBe('d');
      expect(arg.domain).toBe('https://e.example.com');
      expect(arg).not.toHaveProperty('configuration'); // unparsable → skipped
      expect(arg.enableCustomModel).toBe(true);
      expect(arg.customModel).toEqual({ provider: 'x' });
    });

    it('embedded update without name/domain/configuration only writes what it got', async () => {
      prisma.assistant.findFirst.mockResolvedValue(
        ast({ id: 42, name: 'old', type: 4 }),
      );
      prisma.assistant.update.mockResolvedValue(
        ast({ id: 42, name: 'old', type: 4 }),
      );
      await withUser(1, () =>
        makeService(prisma, config).updateEmbedded({
          id: 42,
          description: 'd',
          enable_custom_model: false,
          custom_model: 'gpt',
        } as never),
      );
      const arg = prisma.assistant.update.mock.calls[0][0].data;
      expect(arg).not.toHaveProperty('name');
      expect(arg).not.toHaveProperty('domain');
      expect(arg).not.toHaveProperty('configuration');
      expect(arg.description).toBe('d');
      expect(arg.enableCustomModel).toBe(false);
      expect(arg.customModel).toBe('gpt');

      // unparsable configuration string → field skipped, not clobbered
      await withUser(1, () =>
        makeService(prisma, config).updateEmbedded({
          id: 42,
          name: 'n',
          configuration: '}{',
        }),
      );
      expect(prisma.assistant.update.mock.calls[1][0].data).not.toHaveProperty(
        'configuration',
      );
    });
  });

  describe('guards: currentOid / aesKey', () => {
    it('401s when no user is bound to the request context', async () => {
      await expect(
        requestContextStorage.run({}, () => makeService(prisma, config).list()),
      ).rejects.toThrow(); // UnauthorizedException
      expect(prisma.assistant.findMany).not.toHaveBeenCalled();
    });

    it('fails loudly when the AES key is not configured', async () => {
      const noKeyConfig: MockConfig = {
        get: jest.fn(() => undefined),
      };
      await expect(
        withUser(1, () =>
          makeService(prisma, noKeyConfig).create({ name: 'x', type: 0 }),
        ),
      ).rejects.toThrow(); // aes key missing
      expect(prisma.assistant.create).not.toHaveBeenCalled();
    });
  });

  describe('listRuntimeDatasources (assistant token surface)', () => {
    const withAssistant = <T>(
      assistant: Record<string, unknown> | undefined,
      fn: () => Promise<T>,
    ): Promise<T> => requestContextStorage.run({ assistant } as never, fn);

    function dsService() {
      const dsPrisma = {
        ...prisma,
        datasource: { findMany: jest.fn().mockResolvedValue([]) },
      };
      return {
        svc: makeService(dsPrisma, config),
        findMany: dsPrisma.datasource.findMany,
      };
    }
    const assistant = (over: Record<string, unknown> = {}) => ({
      id: 50,
      oid: 1,
      type: 0,
      domain: null,
      appId: 'app-50',
      ...over,
    });

    it('401s without an assistant context', async () => {
      const { svc } = dsService();
      await expect(
        withAssistant(undefined, () => svc.listRuntimeDatasources()),
      ).rejects.toThrow(); // UnauthorizedException
    });

    it('returns [] for type-1 (host-API) assistants', async () => {
      const { svc, findMany } = dsService();
      await expect(
        withAssistant(assistant({ type: 1 }), () =>
          svc.listRuntimeDatasources(),
        ),
      ).resolves.toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('returns [] for unusable configurations (null, bad JSON, array, scalar, non-object)', async () => {
      const { svc, findMany } = dsService();
      for (const configuration of [
        null,
        'not-json',
        '[1,2]',
        '5',
        5,
        [1, 2], // stored non-string ARRAY → not a config object → []
      ]) {
        await expect(
          withAssistant(assistant({ configuration }), () =>
            svc.listRuntimeDatasources(),
          ),
        ).resolves.toEqual([]);
      }
      expect(findMany).not.toHaveBeenCalled();
    });

    it('accepts a stored configuration OBJECT (Prisma Json column) directly', async () => {
      const { svc, findMany } = dsService();
      findMany.mockResolvedValue([]);
      await withAssistant(
        assistant({ online: true, configuration: { oid: 1 } }),
        () => svc.listRuntimeDatasources(),
      );
      expect(findMany).toHaveBeenCalledWith({
        where: { oid: 1 },
        select: expect.anything(),
        orderBy: { createdAt: 'desc' },
      });
    });

    it('returns [] when oid is missing/non-positive or offline with no public list', async () => {
      const { svc, findMany } = dsService();
      for (const configuration of ['{}', '{"oid":"x"}', '{"oid":0}']) {
        await expect(
          withAssistant(assistant({ configuration }), () =>
            svc.listRuntimeDatasources(),
          ),
        ).resolves.toEqual([]);
      }
      // offline (online not set) + empty public_list → nothing to expose
      await expect(
        withAssistant(
          assistant({ configuration: '{"oid":1,"public_list":[]}' }),
          () => svc.listRuntimeDatasources(),
        ),
      ).resolves.toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('exposes nothing when configuration.oid points at another workspace (configuration is admin-writable JSON)', async () => {
      const { svc, findMany } = dsService();
      await withAssistant(
        // the assistant row belongs to workspace 1; its configuration claims 2
        assistant({
          online: true,
          configuration: '{"oid":2,"public_list":[9]}',
        }),
        () => svc.listRuntimeDatasources(),
      ).then(
        (out) => expect(out).toEqual([]),
        () => void 0,
      );
      expect(findMany).not.toHaveBeenCalled();
    });

    it('online type-0 exposes every workspace datasource', async () => {
      const { svc, findMany } = dsService();
      findMany.mockResolvedValue([
        {
          id: 3,
          name: 'pg',
          description: null,
          type: 'postgresql',
          num: 'public',
        },
      ]);
      const out = await withAssistant(
        assistant({ online: true, configuration: '{"oid":1}' }),
        () => svc.listRuntimeDatasources(),
      );
      expect(findMany).toHaveBeenCalledWith({
        where: { oid: 1 },
        select: expect.anything(),
        orderBy: { createdAt: 'desc' },
      });
      expect(out).toEqual([
        {
          id: 3,
          name: 'pg',
          description: null,
          type: 'postgresql',
          type_name: 'postgresql',
          num: 'public',
        },
      ]);
    });

    it('offline type-0 exposes only the public_list datasources (ids coerced)', async () => {
      const { svc, findMany } = dsService();
      findMany.mockResolvedValue([]);
      await withAssistant(
        assistant({
          configuration: '{"oid":1,"public_list":[2,"x",3.5,4]}',
        }),
        () => svc.listRuntimeDatasources(),
      );
      expect(findMany).toHaveBeenCalledWith({
        where: { oid: 1, id: { in: [2, 4] } },
        select: expect.anything(),
        orderBy: { createdAt: 'desc' },
      });
    });
  });
});

// ImportErrorFileService spec — the download-handle guards behind
// POST /system/download-fail-info and GET /user/errorRecord/:key: the
// mandatory `_error.xlsx` suffix, basename/traversal rejection, and strict
// inside-directory resolution.
import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ImportErrorFileService } from './import-error-file.service';
import { configFrom } from '../../testing/config-mock';

// mkdtemp: run-unique and atomic (no Date/Math.random naming); removed in
// afterAll so a spec run never leaves workbooks behind in the OS temp folder.
const dir = mkdtempSync(join(tmpdir(), 'import-error-spec-'));

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

function makeService() {
  return new ImportErrorFileService(configFrom({ 'importError.dir': dir }));
}

async function writeFixture(service: ImportErrorFileService) {
  return service.write({
    prefix: 'terminology',
    headers: ['word', 'description'],
    rows: [['dup', 'x']],
    messages: ['术语「dup」已存在'],
  });
}

describe('ImportErrorFileService', () => {
  const service = makeService();

  describe('write', () => {
    it('writes the workbook and returns a valid handle', async () => {
      const filename = await writeFixture(service);
      expect(filename).toMatch(/^terminology_\d+_[a-f0-9]{8}_error\.xlsx$/);
      await expect(fs.access(join(dir, filename))).resolves.toBeUndefined();
    });

    it('rejects mismatched rows/messages lengths', async () => {
      await expect(
        service.write({
          prefix: 'user',
          headers: ['account'],
          rows: [['a'], ['b']],
          messages: ['one'],
        }),
      ).rejects.toThrow('length mismatch');
    });
  });

  describe('resolveDownload (download guard)', () => {
    it('resolves a handle written by write()', async () => {
      const filename = await writeFixture(service);
      await expect(service.resolveDownload(filename)).resolves.toBe(
        join(dir, filename),
      );
    });

    it('rejects traversal paths (404, stays inside the dir)', async () => {
      await expect(
        service.resolveDownload('../' + 'x'.repeat(8) + '_error.xlsx'),
      ).rejects.toThrow('File not found');
      await expect(
        service.resolveDownload('nested/' + 'x'.repeat(8) + '_error.xlsx'),
      ).rejects.toThrow('File not found');
    });

    it('rejects handles without the _error.xlsx suffix (400)', async () => {
      await expect(
        service.resolveDownload('users_export.xlsx'),
      ).rejects.toThrow('Only import error files can be downloaded');
      // even a real file with the wrong suffix is refused
      await fs.writeFile(join(dir, 'plain.txt'), 'x');
      await expect(service.resolveDownload('plain.txt')).rejects.toThrow(
        'Only import error files can be downloaded',
      );
    });

    it('rejects a well-formed handle that does not exist (404)', async () => {
      await expect(
        service.resolveDownload('terminology_1_deadbeef_error.xlsx'),
      ).rejects.toThrow('File not found');
    });
  });

  describe('delete', () => {
    it('removes an existing handle and is a no-op for anything else', async () => {
      const filename = await writeFixture(service);
      await service.delete(filename);
      await expect(service.resolveDownload(filename)).rejects.toThrow(
        'File not found',
      );
      // invalid / missing handles do not throw
      await expect(service.delete('../../etc/passwd')).resolves.toBeUndefined();
      await expect(
        service.delete('terminology_1_deadbeef_error.xlsx'),
      ).resolves.toBeUndefined();
    });
  });
});

describe('ImportErrorFileService residual arms', () => {
  const service = makeService();

  it('defaults the directory to uploads/import-errors when config has none', async () => {
    const bare = new ImportErrorFileService({
      get: () => undefined,
    } as ConfigService);
    const mkdirSpy = jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    const writeFileSpy = jest
      .spyOn(fs, 'writeFile')
      .mockResolvedValue(undefined);
    try {
      const filename = await bare.write({
        prefix: 'terminology',
        headers: ['word'],
        rows: [['a']],
        messages: ['boom'],
      });
      expect(mkdirSpy).toHaveBeenCalledWith(resolve('uploads/import-errors'), {
        recursive: true,
      });
      expect(writeFileSpy).toHaveBeenCalledWith(
        resolve('uploads/import-errors', filename),
        expect.any(Buffer),
      );
    } finally {
      mkdirSpy.mockRestore();
      writeFileSpy.mockRestore();
    }
  });

  it('falls back to the "import" prefix for non-identifier prefixes', async () => {
    const filename = await service.write({
      prefix: 'bad prefix!',
      headers: ['a'],
      rows: [['x']],
      messages: ['err'],
    });
    expect(filename).toMatch(/^import_\d+_[a-f0-9]{8}_error\.xlsx$/);
    await service.delete(filename);
  });

  it('maps null row cells to empty workbook cells', async () => {
    const filename = await service.write({
      prefix: 'terminology',
      headers: ['word', 'description'],
      rows: [[null, 'kept']],
      messages: [undefined as unknown as string],
    });
    // both write paths (nullish cell + missing message → '') succeed
    expect(filename).toMatch(/^terminology_/);
    await service.delete(filename);
  });

  it('delete swallows an unlink failure after the file resolved', async () => {
    const filename = await service.write({
      prefix: 'terminology',
      headers: ['a'],
      rows: [['x']],
      messages: ['err'],
    });
    const unlinkSpy = jest
      .spyOn(fs, 'unlink')
      .mockRejectedValueOnce(new Error('EACCES'));
    try {
      await expect(service.delete(filename)).resolves.toBeUndefined();
    } finally {
      unlinkSpy.mockRestore();
      await service.delete(filename);
    }
  });
});

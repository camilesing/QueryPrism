// AppearanceFileService spec — the validation + path-traversal guards that
// back the PUBLIC unauthenticated GET /system/appearance/picture/:file route
// and the admin upload (extension allowlist, 5MB cap, file-id shape,
// resolve stays inside the configured directory).
import { mkdtempSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { AppearanceFileService } from './appearance-file.service';
import { configFrom } from '../testing/config-mock';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function makeService(dir: string) {
  return new AppearanceFileService(configFrom({ 'appearance.uploadDir': dir }));
}

function upload(originalname: string, size = 8, buffer = PNG) {
  return { originalname, size, buffer } as Express.Multer.File;
}

/** mkdtemp is atomic and run-unique (no Date/Math.random naming); every
 *  directory is tracked so the spec leaves nothing behind in the OS temp
 *  folder — a spec run must be repeatable without piling up leftovers. */
const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(
    tmpDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('AppearanceFileService.save', () => {
  const dir = makeTmpDir('appearance-spec-');
  const service = makeService(dir);

  it('persists a valid image and returns an opaque file id', async () => {
    const fileId = await service.save(upload('logo.png,web'));
    expect(fileId).toMatch(/^[a-f0-9]{32}\.png$/);
    await expect(fs.access(join(dir, fileId))).resolves.toBeUndefined();
  });

  it('rejects a disallowed extension', async () => {
    await expect(service.save(upload('shell.sh,web'))).rejects.toThrow(
      'Only png/jpg/jpeg/svg/webp/gif',
    );
  });

  it('rejects files over 5MB', async () => {
    await expect(
      service.save(upload('big.png,web', 5 * 1024 * 1024 + 1)),
    ).rejects.toThrow('5MB');
  });

  it('extracts the extension from before the flag suffix, not the flag', async () => {
    // "<name>,<flag>" — a flag containing dots must not mask the extension
    const fileId = await service.save(upload('photo.jpeg,mobileLoginBg'));
    expect(fileId).toMatch(/^[a-f0-9]{32}\.jpe?g$/);
  });
});

describe('AppearanceFileService.resolve (public GET guard)', () => {
  const dir = makeTmpDir('appearance-spec-');
  const service = makeService(dir);

  beforeAll(async () => {
    // a real file so the happy path passes fs.access (mkdtemp made the dir)
    await fs.writeFile(join(dir, 'a'.repeat(32) + '.png'), PNG);
  });

  it('serves an existing well-formed file id', async () => {
    await expect(service.exists('a'.repeat(32) + '.png')).resolves.toBe(true);
  });

  it('rejects traversal ids (never resolves outside the dir)', async () => {
    await expect(service.exists('../' + 'a'.repeat(32) + '.png')).resolves.toBe(
      false,
    );
    await expect(
      service.exists('..%2F' + 'a'.repeat(32) + '.png'),
    ).resolves.toBe(false);
  });

  it('rejects ids that do not match the generated shape', async () => {
    await expect(service.exists('not-a-file-id.png')).resolves.toBe(false);
    await expect(service.exists('Z'.repeat(32) + '.png')).resolves.toBe(false);
    // .php / .exe are not in the generated extension set
    await expect(service.exists('a'.repeat(32) + '.php')).resolves.toBe(false);
  });

  it('delete is a no-op for invalid ids (never unlinks outside the dir)', async () => {
    await expect(service.delete('../../etc/passwd')).resolves.toBeUndefined();
  });
});

describe('AppearanceFileService residual arms', () => {
  const dir = makeTmpDir('appearance-spec-tail-');
  const service = makeService(dir);

  it('falls back to the default upload dir when config has none', () => {
    const bare = new AppearanceFileService({
      get: () => undefined,
    } as ConfigService);
    expect(bare.pathFor(`${'a'.repeat(32)}.png`)).toBe(
      resolve('uploads/appearance', `${'a'.repeat(32)}.png`),
    );
  });

  it('treats a missing originalname as an empty name (no extension)', async () => {
    await expect(
      service.save({ originalname: undefined, size: 8, buffer: PNG } as never),
    ).rejects.toThrow('Only png/jpg/jpeg/svg/webp/gif');
  });

  it('accepts an originalname without a flag suffix', async () => {
    const fileId = await service.save(upload('plainlogo.png'));
    expect(fileId).toMatch(/^[a-f0-9]{32}\.png$/);
  });

  it('deletes a previously saved file and swallows missing-file errors', async () => {
    const fileId = await service.save(upload('gone.png,web'));
    await expect(service.delete(fileId)).resolves.toBeUndefined();
    await expect(fs.access(join(dir, fileId))).rejects.toThrow();
    // well-formed id that was never written: unlink ENOENT is swallowed
    await expect(
      service.delete(`${'c'.repeat(32)}.png`),
    ).resolves.toBeUndefined();
  });

  it('exists() is false for a well-formed id whose file is missing', async () => {
    await expect(service.exists(`${'d'.repeat(32)}.png`)).resolves.toBe(false);
  });

  it('maps every allowed extension to its media type', () => {
    const id = (ext: string) => `${'a'.repeat(32)}${ext}`;
    expect(service.mediaType(id('.png'))).toBe('image/png');
    expect(service.mediaType(id('.svg'))).toBe('image/svg+xml');
    expect(service.mediaType(id('.webp'))).toBe('image/webp');
    expect(service.mediaType(id('.gif'))).toBe('image/gif');
    expect(service.mediaType(id('.jpg'))).toBe('image/jpeg');
    expect(service.mediaType(id('.jpeg'))).toBe('image/jpeg');
  });
});

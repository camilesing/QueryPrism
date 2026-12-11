import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistry } from './skill-registry';

// The registry scans real directories; every test builds a throw-away skill
// tree under the OS temp dir and points `skill.roots` at it.
let base = '';

function skill(
  dir: string,
  name: string,
  colorSection = true,
  sectionBody = 'Luminance carries data.',
): void {
  mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(
    join(base, dir, 'SKILL.md'),
    [
      '---',
      `name: ${name}`,
      'description: A demo skill.',
      '---',
      colorSection ? '## 六、颜色：一套色彩系统' : '',
      colorSection ? sectionBody : '',
    ].join('\n'),
  );
}

function makeRegistry(prisma: Record<string, any>, roots: string) {
  const config = {
    get: jest.fn((key: string) =>
      key === 'skill.roots'
        ? roots
        : key === 'skill.styleGuideChars'
          ? 16000
          : undefined,
    ),
  };
  return new SkillRegistry(prisma as never, config as never);
}

/** A stateful SystemVariable double: what upsert writes, findUnique reads. */
function prismaWith(enabled: unknown) {
  let value = enabled;
  return {
    systemVariable: {
      findUnique: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(value === undefined ? null : { value }),
        ),
      upsert: jest.fn().mockImplementation((args: any) => {
        value = args.update.value ?? args.create.value;
        return Promise.resolve({});
      }),
    },
  };
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'qp-registry-'));
  skill('a/color-skill', 'color-skill');
  skill('b/plain-skill', 'plain-skill', false);
  skill('c/long-skill', 'long-skill', true, 'Rule line. '.repeat(200));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('SkillRegistry', () => {
  it('boots quietly without roots and scans nothing', () => {
    const reg = makeRegistry(prismaWith(undefined), '');
    reg.onModuleInit();
    expect(reg.snapshot().skills).toEqual([]);
    expect(reg.roots()).toEqual([]);
  });

  it('scans the roots at boot, caches briefs and reports missing roots', () => {
    const reg = makeRegistry(
      prismaWith(undefined),
      `${base}/a;${base}/b,${base}/nope`,
    );
    reg.onModuleInit();
    expect(reg.snapshot().skills.map((s) => s.name)).toEqual([
      'color-skill',
      'plain-skill',
    ]);
    expect(reg.snapshot().missingRoots).toEqual([join(base, 'nope')]);
    expect(reg.briefOf('color-skill')).toContain('Luminance carries data');
    expect(reg.briefOf('plain-skill')).toBe('');
    expect(reg.get('color-skill')?.name).toBe('color-skill');
    expect(reg.get('nope')).toBeUndefined();
  });

  it('persists the enabled set through SystemVariable and dedupes', async () => {
    const prisma = prismaWith(undefined);
    const reg = makeRegistry(prisma, `${base}/a;${base}/b`);
    reg.onModuleInit();
    expect(await reg.enabledNames()).toEqual([]);
    expect(await reg.setEnabled('color-skill', true)).toEqual(['color-skill']);
    expect(prisma.systemVariable.upsert).toHaveBeenCalledWith({
      where: { name: 'skill.enabled' },
      create: expect.objectContaining({
        name: 'skill.enabled',
        type: 'skill',
        value: ['color-skill'],
      }),
      update: { value: ['color-skill'] },
    });
    expect(await reg.setEnabled('color-skill', true)).toEqual(['color-skill']);
    expect(await reg.setEnabled('plain-skill', true)).toEqual([
      'color-skill',
      'plain-skill',
    ]);
    expect(await reg.setEnabled('color-skill', false)).toEqual(['plain-skill']);
  });

  it('concatenates only enabled skills that carry a style guide, within budget', async () => {
    const reg = makeRegistry(
      prismaWith(['plain-skill', 'color-skill', 'ghost']),
      base,
    );
    reg.onModuleInit();
    const guides = await reg.styleGuides();
    expect(guides.skills).toEqual(['color-skill']);
    expect(guides.text).toContain('## Skill: color-skill');
    expect(guides.text).not.toContain('plain-skill');

    const tight = makeRegistry(prismaWith(['long-skill']), base);
    (tight as any).config.get = jest.fn((key: string) =>
      key === 'skill.styleGuideChars'
        ? 500
        : key === 'skill.roots'
          ? base
          : undefined,
    );
    tight.onModuleInit();
    const capped = await tight.styleGuides();
    expect(capped.skills).toEqual(['long-skill']);
    expect(capped.text.length).toBeLessThanOrEqual(515);
    expect(capped.text).toContain('…[truncated]');

    // A room too small for a meaningful excerpt skips the skill instead of
    // pushing a few characters.
    const tiny = makeRegistry(prismaWith(['long-skill']), base);
    (tiny as any).config.get = jest.fn((key: string) =>
      key === 'skill.styleGuideChars'
        ? 200
        : key === 'skill.roots'
          ? base
          : undefined,
    );
    tiny.onModuleInit();
    expect((await tiny.styleGuides()).skills).toEqual([]);
  });

  it('reads a non-array persisted value as an empty set', async () => {
    const reg = makeRegistry(prismaWith('junk'), base);
    expect(await reg.enabledNames()).toEqual([]);
  });
});

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { SkillController } from './skill.controller';
import type { SkillRegistry } from './skill-registry';
import type { SkillMeta } from './skill-loader';

const meta = (over: Partial<SkillMeta> = {}): SkillMeta => ({
  name: 'demo',
  description: 'A demo skill.',
  dir: '/srv/skills/demo',
  root: '/srv/skills',
  license: 'mit',
  resources: [
    { path: 'mono-tokens.js', kind: 'tokens', bytes: 10 },
    { path: 'references/design.md', kind: 'reference', bytes: 10 },
  ],
  fileCount: 3,
  bytes: 30,
  ...over,
});

function makeController(over: Partial<Record<keyof SkillRegistry, any>> = {}) {
  const registry = {
    snapshot: () => ({
      skills: [meta()],
      missingRoots: ['/srv/missing'],
    }),
    enabledNames: jest.fn().mockResolvedValue(['demo']),
    setEnabled: jest.fn().mockResolvedValue([]),
    briefOf: jest.fn((name: string) =>
      name === 'demo' ? '## Skill: demo\nLuminance carries data.' : '',
    ),
    guideCharBudget: () => 16000,
    // the CONFIGURED roots — unlike the skills' own `root`, a directory that
    // holds no skill is still listed
    roots: jest.fn(() => ['/srv/skills', '/srv/empty']),
    get: jest.fn((name: string) => (name === 'demo' ? meta() : undefined)),
    rescan: jest.fn(),
    ...over,
  };
  return {
    ctl: new SkillController(registry as unknown as SkillRegistry),
    registry,
  };
}

describe('SkillController', () => {
  it('lists skills with enabled flags, roots, missing roots and the budget', async () => {
    const { ctl } = makeController();
    const out = await ctl.list();
    expect(out.roots).toEqual(['/srv/skills', '/srv/empty']);
    expect(out.missing_roots).toEqual(['/srv/missing']);
    expect(out.guide_chars).toBe(16000);
    expect(out.skills).toHaveLength(1);
    expect(out.skills[0]).toMatchObject({
      name: 'demo',
      enabled: true,
      license: 'mit',
      has_style_guide: true,
      file_count: 3,
      resource_counts: {
        tokens: 1,
        reference: 1,
        template: 0,
        script: 0,
        asset: 0,
        other: 0,
      },
    });
  });

  it('lists the configured roots minus the missing ones, whatever they hold', async () => {
    const { ctl } = makeController({
      snapshot: () => ({ skills: [], missingRoots: ['/srv/gone'] }),
      roots: () => ['/srv/empty', '/srv/gone'],
    });
    const out = await ctl.list();
    expect(out.skills).toEqual([]);
    expect(out.roots).toEqual(['/srv/empty']);
    expect(out.missing_roots).toEqual(['/srv/gone']);
  });

  it('rescans before listing', async () => {
    const { ctl, registry } = makeController();
    await ctl.rescan();
    expect(registry.rescan).toHaveBeenCalledTimes(1);
  });

  it('toggles a skill and returns the item + the persisted list', async () => {
    const { ctl, registry } = makeController();
    const out = await ctl.toggle('demo', { enabled: false });
    expect(registry.setEnabled).toHaveBeenCalledWith('demo', false);
    expect(out.skill.enabled).toBe(false);
    expect(out.enabled).toEqual([]);
  });

  it('404s an unknown skill and 400s a name that cannot be a path segment', async () => {
    const { ctl } = makeController();
    await expect(ctl.toggle('ghost', { enabled: true })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(ctl.toggle('..', { enabled: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(ctl.detail('a/b')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('detail carries the resources and the exact brief the prompt receives', async () => {
    const { ctl } = makeController();
    const out = await ctl.detail('demo');
    expect(out.skill.enabled).toBe(true);
    expect(out.resources.map((r: { path: string }) => r.path)).toEqual([
      'mono-tokens.js',
      'references/design.md',
    ]);
    expect(out.brief).toContain('Luminance carries data');
  });
});

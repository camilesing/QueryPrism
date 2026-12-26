import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  buildSkillStyleBrief,
  classifyResource,
  parseSkillMarkdown,
  scanSkillRoots,
  sniffLicense,
  splitSections,
} from './skill-loader';

// The loader reads real directories, so every test builds a throw-away skill
// tree under the OS temp dir (cleaned in afterAll).
let base = '';

function file(path: string, content: string): void {
  const full = join(base, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

/** A minimal skill with the pieces the brief reads. `plain` writes a skill
 *  whose SKILL.md carries only workflow sections (nothing style-related). */
function makeSkill(
  dir: string,
  extra: {
    license?: string;
    tokens?: boolean;
    /** A token file large enough to hit the brief's per-item cap. */
    bigTokens?: boolean;
    plain?: boolean;
  } = {},
): void {
  const style = extra.plain
    ? []
    : [
        '## 六、颜色：一套色彩系统',
        '',
        'Luminance carries data. One color system per deliverable; contrast 4.5:1.',
        '',
        '### custom 色板',
        '',
        'Deeper heading stays inside the color section.',
      ];
  file(
    `${dir}/SKILL.md`,
    [
      '---',
      `name: ${basename(dir)}`,
      'description: >',
      '  A demo skill whose description',
      '  folds across lines.',
      '---',
      '',
      '# Demo',
      '',
      '## 零、输出模式与模板优先硬约束',
      '',
      'Workflow rules that must NOT enter the brief.',
      '',
      ...style,
      '',
      '## 八、交付前自检清单',
      '',
      'Checklist that must NOT enter the brief either.',
    ].join('\n'),
  );
  if (extra.license) file(`${dir}/LICENSE`, extra.license);
  if (extra.bigTokens) {
    file(
      `${dir}/mono-tokens.js`,
      Array.from(
        { length: 80 },
        (_, i) => `const C${i} = '#1C1C1A'; // shade ${i}`,
      ).join('\n'),
    );
  }
  if (extra.tokens) {
    file(
      `${dir}/mono-tokens.js`,
      "const INK = '#1C1C1A';\nconst PAPER = '#F0EFEB';",
    );
    file(
      `${dir}/templates/gallery.html`,
      '<html>' + 'x'.repeat(10) + '</html>',
    );
    file(
      `${dir}/references/data-driven-design.md`,
      '# Data driven design\nPick the mark by the comparison.',
    );
    file(`${dir}/references/feishu-doc-card.md`, '# Card protocol');
    file(`${dir}/scripts/validate.mjs`, 'export {}');
  }
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'qp-skills-'));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('parseSkillMarkdown', () => {
  it('reads the frontmatter and folds a multi-line description', () => {
    const md = parseSkillMarkdown(
      '---\nname: chart-assistant\ndescription: >\n  first line\n  second line\ncompatibility: x\n---\n# Body\ntext',
    );
    expect(md.name).toBe('chart-assistant');
    expect(md.description).toBe('first line second line');
    expect(md.body.startsWith('# Body')).toBe(true);
  });

  it('returns the whole text as body without frontmatter and tolerates broken YAML', () => {
    expect(parseSkillMarkdown('# only body').body).toBe('# only body');
    const broken = parseSkillMarkdown('---\nname: [unclosed\n---\nbody');
    expect(broken.name).toBeUndefined();
    expect(broken.body.trim()).toBe('body');
  });
});

describe('classifyResource / sniffLicense', () => {
  it('classifies by name + extension', () => {
    expect(classifyResource('mono-tokens.js')).toBe('tokens');
    expect(classifyResource('src/color-presets.js')).toBe('tokens');
    expect(classifyResource('theme.json')).toBe('tokens');
    expect(classifyResource('references/mbb.md')).toBe('reference');
    expect(classifyResource('templates/lupi-gallery.html')).toBe('template');
    expect(classifyResource('scripts/validate.mjs')).toBe('script');
    expect(classifyResource('docs/assets/a.png')).toBe('asset');
    expect(classifyResource('Makefile')).toBe('other');
  });

  it('sniffs the license family from the LICENSE head', () => {
    expect(sniffLicense('PolyForm Noncommercial License 1.0.0\n...')).toBe(
      'noncommercial',
    );
    expect(sniffLicense('MIT License\n\nCopyright (c)')).toBe('mit');
    expect(sniffLicense('Apache License\nVersion 2.0')).toBe('apache-2.0');
    expect(sniffLicense('Proprietary. All rights reserved.')).toBe(
      'proprietary',
    );
    expect(sniffLicense(undefined)).toBe('unknown');
    expect(sniffLicense('something else')).toBe('unknown');
  });
});

describe('splitSections', () => {
  it('cuts at level 1-2 headings and keeps deeper headings inside', () => {
    const sections = splitSections(
      'intro\n## A\na1\n### A.1\na1.1\n## B\nb1\n# C\nc1',
    );
    expect(sections.map((s) => s.heading)).toEqual(['A', 'B', 'C']);
    expect(sections[0].body).toContain('### A.1');
    expect(sections[0].body).toContain('a1.1');
    expect(sections[1].body.trim()).toBe('b1');
  });
});

describe('scanSkillRoots', () => {
  it('discovers a bare skill dir and a monorepo nesting, sorted by name', () => {
    makeSkill('repo-a/lieflat-ish', {
      license: 'PolyForm Noncommercial License 1.0.0',
    });
    makeSkill('repo-b/skills/chart-assistant', {
      license: 'MIT License',
      tokens: true,
    });
    makeSkill('repo-b/skills/zzz-last');
    const result = scanSkillRoots([
      join(base, 'repo-a'),
      join(base, 'repo-b'),
      join(base, 'not-there'),
    ]);
    expect(result.missingRoots).toEqual([join(base, 'not-there')]);
    expect(result.skills.map((s) => s.name)).toEqual([
      'chart-assistant',
      'lieflat-ish',
      'zzz-last',
    ]);
    const monorepo = result.skills.find((s) =>
      s.dir.endsWith('chart-assistant'),
    )!;
    expect(monorepo.license).toBe('mit');
    expect(monorepo.root).toBe(join(base, 'repo-b'));
    // SKILL.md + LICENSE + the four resource files.
    expect(monorepo.fileCount).toBe(7);
    expect(monorepo.resources.map((r) => r.kind)).toEqual(
      expect.arrayContaining(['tokens', 'template', 'reference', 'script']),
    );
    // SKILL.md itself is counted but not indexed as a resource.
    expect(monorepo.resources.some((r) => r.path === 'SKILL.md')).toBe(false);
    expect(
      result.skills.find((s) => s.dir.endsWith('lieflat-ish'))!.license,
    ).toBe('noncommercial');
  });

  it('does not descend into a skill directory looking for more skills', () => {
    makeSkill('repo-c/outer');
    makeSkill('repo-c/outer/nested-skill');
    const result = scanSkillRoots([join(base, 'repo-c')]);
    expect(result.skills.map((s) => s.dir)).toEqual([
      join(base, 'repo-c/outer'),
    ]);
  });
});

describe('buildSkillStyleBrief', () => {
  it('keeps the description, token files and style sections; drops workflow sections', () => {
    makeSkill('brief/skill', { tokens: true });
    const [skill] = scanSkillRoots([join(base, 'brief')]).skills;
    const brief = buildSkillStyleBrief(skill, skill.dir);
    expect(brief).toContain('## Skill: skill');
    expect(brief).toContain('folds across lines');
    expect(brief).toContain('### Design tokens: mono-tokens.js');
    expect(brief).toContain("const INK = '#1C1C1A'");
    expect(brief).toContain('### 六、颜色：一套色彩系统');
    expect(brief).toContain('contrast 4.5:1');
    expect(brief).toContain('### Reference: references/data-driven-design.md');
    expect(brief).not.toContain('Workflow rules');
    expect(brief).not.toContain('Checklist');
    expect(brief).not.toContain('feishu-doc-card');
    expect(brief).not.toContain('gallery.html');
  });

  it('returns an empty brief for a skill without any style material and respects the cap', () => {
    makeSkill('plain/skill', { plain: true });
    const [skill] = scanSkillRoots([join(base, 'plain')]).skills;
    expect(buildSkillStyleBrief(skill, skill.dir)).toBe('');
    makeSkill('capped/skill', { bigTokens: true });
    const [capped] = scanSkillRoots([join(base, 'capped')]).skills;
    const brief = buildSkillStyleBrief(capped, capped.dir, {
      maxChars: 700,
      perItemChars: 300,
    });
    expect(brief.length).toBeLessThanOrEqual(700);
    expect(brief).toContain('…[truncated]');
    expect(brief).toContain('### Design tokens: mono-tokens.js');
    // The 80-line token file was cut well before its end.
    expect(brief).not.toContain('shade 79');
  });

  it('orders token files (token-named, then size, then path), skips empty/tiny ones and fences embedded ```', () => {
    makeSkill('tokens/skill', { tokens: true });
    // A second-tier token file (not token-named) lands after every
    // token-named one; same-rank same-size files fall back to path order.
    file('tokens/skill/theme.json', '{"ink":"#000000001"}');
    file('tokens/skill/palette-a.json', '{"ink":"#000000002"}');
    file('tokens/skill/palette-b.json', '{"ink":"#000000003"}');
    // An empty token file and one under the 20-char floor are skipped.
    file('tokens/skill/tokens-empty.json', '');
    file('tokens/skill/tokens-tiny.json', '{"a":1}');
    // An embedded ``` in the sample wraps the fence in four ticks.
    file(
      'tokens/skill/tokens-fence.js',
      'const sample = ```js\nconst token = "#1C1C1A"; // 20+ chars of sample\n```;',
    );
    const [skill] = scanSkillRoots([join(base, 'tokens')]).skills;
    const brief = buildSkillStyleBrief(skill, skill.dir);
    const at = (marker: string) => brief.indexOf(marker);
    for (const marker of [
      '### Design tokens: mono-tokens.js',
      '### Design tokens: tokens-fence.js',
      '### Design tokens: theme.json',
      '### Design tokens: palette-a.json',
      '### Design tokens: palette-b.json',
    ]) {
      expect(at(marker)).toBeGreaterThan(-1);
    }
    for (const named of ['mono-tokens.js', 'tokens-fence.js']) {
      expect(at(`### Design tokens: ${named}`)).toBeLessThan(
        at('### Design tokens: theme.json'),
      );
    }
    expect(at('### Design tokens: palette-a.json')).toBeLessThan(
      at('### Design tokens: palette-b.json'),
    );
    expect(brief).not.toContain('tokens-empty');
    expect(brief).not.toContain('tokens-tiny');
    expect(brief).toContain('````\nconst sample');
  });

  it('ranks style sections color → typography → general, skips a short one, and heads a skill without a description with the bare title', () => {
    makeSkill('sections/skill', { plain: true });
    file(
      'sections/skill/SKILL.md',
      [
        '---',
        'name: skill',
        '---',
        '',
        '# Demo',
        '',
        '## Design principles',
        '',
        'Keep one visual idea per deliverable and let the data decide.',
        '',
        '## Motion',
        '',
        'Short.',
        '',
        '## Typography',
        '',
        'Set figures in a mono face with tabular numerals.',
        '',
        '## Color',
        '',
        'Luminance carries data; contrast 4.5:1.',
      ].join('\n'),
    );
    const [skill] = scanSkillRoots([join(base, 'sections')]).skills;
    const brief = buildSkillStyleBrief(skill, skill.dir);
    const at = (marker: string) => brief.indexOf(marker);
    expect(brief.startsWith('## Skill: skill\n\n### Color')).toBe(true);
    expect(at('### Color')).toBeLessThan(at('### Typography'));
    expect(at('### Typography')).toBeLessThan(at('### Design principles'));
    expect(brief).not.toContain('Short.');
  });

  it('reference markdown: API/SDK docs and empty files are skipped; a tight budget stops the list', () => {
    makeSkill('refs/skill', { tokens: true });
    file(
      'refs/skill/references/api/style-guide.md',
      '# Style\n' + 'x'.repeat(100),
    );
    file('refs/skill/references/style-empty.md', '');
    file(
      'refs/skill/references/design-large.md',
      '# Design\n' + 'lorem ipsum dolor sit amet '.repeat(120),
    );
    const [skill] = scanSkillRoots([join(base, 'refs')]).skills;
    const brief = buildSkillStyleBrief(skill, skill.dir);
    expect(brief).not.toContain('api/style-guide');
    expect(brief).not.toContain('style-empty');
    expect(brief).toContain('### Reference: references/design-large.md');
    // The large reference is cut at the item cap (2000) and still does not
    // fit a 1500-char brief → the reference loop stops at it.
    const tight = buildSkillStyleBrief(skill, skill.dir, { maxChars: 1500 });
    expect(tight).toContain('### Design tokens: mono-tokens.js');
    expect(tight).toContain('### 六、颜色：一套色彩系统');
    // the small data-driven reference still fits; the large one stops the loop
    expect(tight).toContain('### Reference: references/data-driven-design.md');
    expect(tight).not.toContain('### Reference: references/design-large.md');
    // A non-finite or negative budget clamps every item to nothing: no
    // token/section block survives the 20-char floor.
    for (const maxChars of [NaN, -1]) {
      const odd = buildSkillStyleBrief(skill, skill.dir, { maxChars });
      expect(odd).not.toContain('### Design tokens');
      expect(odd).not.toContain('### 六、颜色');
    }
  });
});

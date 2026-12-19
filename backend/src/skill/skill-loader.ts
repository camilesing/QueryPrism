// skill-loader — reads Agent Skills (the SKILL.md format: YAML frontmatter +
// markdown body + relative resource files) from configured directories and
// distils the DESIGN knowledge of a skill into a bounded text block for the
// style_theme prompt. Pure functions over node:fs — no Nest deps — so the
// registry stays thin and this stays unit-testable against temp directories.
//
// Two skill repos ship the same format and are both discovered by one walk:
// a bare skill directory (`<root>/lieflat-charts/SKILL.md`) and a monorepo
// nesting them (`<root>/skills/skills/chart-assistant/SKILL.md`); every
// directory holding a SKILL.md is one skill and is not descended further.
//
// What is read, and what is deliberately NOT read:
//   - SKILL.md: frontmatter (name, description) + the markdown sections whose
//     heading matches the style vocabulary (color / palette / typography /
//     layout / 配色 / 字体 ...). Workflow sections (how to run scripts, how
//     to deliver, attribution notices) are skipped — they describe an agent
//     workflow QueryPrism does not run; only the design rules are wanted.
//   - Token-like resources (*token*.js, *preset*.js, *theme*.json,
//     *color*.js): the shared visual-token files a skill ships, head-capped.
//     They are the most compact statement of a design system.
//   - Reference markdown whose FILE NAME matches the vocabulary, head only.
//   Templates (HTML galleries), scripts and binaries are indexed (name +
//   size) for the admin page but never enter the prompt: a template is an
//   implementation to copy, not a style rule, and galleries run to MBs.
//
// Known limitations: section selection is heading-keyword based — a skill
// whose style rules sit under an unrelated heading is represented only by
// its description and token files; the brief is text only (no images); the
// license is sniffed from the LICENSE file's first lines, not verified.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

export type SkillResourceKind =
  | 'tokens'
  | 'reference'
  | 'template'
  | 'script'
  | 'asset'
  | 'other';

export interface SkillResource {
  /** Path relative to the skill directory (POSIX separators). */
  path: string;
  kind: SkillResourceKind;
  bytes: number;
}

/** What the LICENSE file looks like. `noncommercial` is surfaced by the
 *  admin page: such a skill needs a commercial license for product use. */
export type SkillLicense =
  | 'mit'
  | 'apache-2.0'
  | 'noncommercial'
  | 'proprietary'
  | 'unknown';

export interface SkillMeta {
  name: string;
  description: string;
  /** Absolute skill directory (the one holding SKILL.md). */
  dir: string;
  /** The configured root the skill was found under. */
  root: string;
  license: SkillLicense;
  resources: SkillResource[];
  /** Indexed files (SKILL.md included). */
  fileCount: number;
  /** Sum of the indexed files' sizes. */
  bytes: number;
}

export interface ScanOptions {
  /** Directory levels walked below each root (default 4). */
  maxDepth?: number;
  /** Files above this size are not indexed (default 512 KB). */
  maxFileBytes?: number;
  /** Stop after this many skills (default 200). */
  maxSkills?: number;
}

export interface ScanResult {
  skills: SkillMeta[];
  /** Roots that are not directories (unset, typo, not mounted). */
  missingRoots: string[];
}

export interface BriefOptions {
  /** Total characters of one skill's brief (default 7000). */
  maxChars?: number;
  /** Characters kept per file / section (default 4000). */
  perItemChars?: number;
}

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_SKILLS = 200;
const DEFAULT_BRIEF_CHARS = 8000;
const DEFAULT_ITEM_CHARS = 4000;
const DESCRIPTION_MAX = 400;

/** Directories never walked into. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.cache', '.git']);

/** The style vocabulary: a SKILL.md heading or a reference file name has to
 *  match it to enter the brief. */
const STYLE_WORDS =
  /colou?r|palette|token|theme|typograph|font|layout|style|design|visual|contrast|accessib|motion|anim|grammar|mono|mbb|配色|色彩|彩色|颜色|色板|语法|样式|风格|主题|字体|排版|版式|设计|视觉|对比度|动效|动画/i;

/** Token files are NAMED as such (mono-tokens.js, color-presets.js); a bare
 *  "color" in an example's file name is a spec, not a design system. */
const TOKEN_NAME = /token|preset|palette|theme/i;
const TOKEN_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.css']);
const TOKEN_MAX_BYTES = 64 * 1024;
/** Path segments that mark a file as an example rather than a rule. */
const EXAMPLE_PATH =
  /(^|\/)(examples?|cases?|fixtures?|tests?|demos?|samples?)(\/|$)/i;

/** The share of a brief's budget each category may use; what is left after
 *  tokens + sections goes to reference excerpts. */
const TOKEN_SHARE = 0.4;
const SECTION_SHARE = 0.45;

// --- SKILL.md ---------------------------------------------------------------

export interface SkillMarkdown {
  name?: string;
  description?: string;
  body: string;
}

const FRONTMATTER = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/;

/** Split a SKILL.md into its frontmatter (name / description) and body.
 *  A file without frontmatter is all body. A frontmatter that is not a
 *  mapping yields no name / description. */
export function parseSkillMarkdown(text: string): SkillMarkdown {
  const m = FRONTMATTER.exec(text);
  if (!m) return { body: text };
  let meta: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(m[1]) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>;
    }
  } catch {
    meta = {};
  }
  return {
    name: typeof meta.name === 'string' ? meta.name.trim() : undefined,
    description:
      typeof meta.description === 'string'
        ? collapse(meta.description)
        : undefined,
    body: text.slice(m[0].length),
  };
}

/** Whitespace-run → single space, trimmed (frontmatter descriptions fold). */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// --- resource classification ------------------------------------------------

export function classifyResource(
  relPath: string,
  bytes = 0,
): SkillResourceKind {
  const file = basename(relPath).toLowerCase();
  const ext = extname(file);
  if (
    TOKEN_EXT.has(ext) &&
    TOKEN_NAME.test(file) &&
    !EXAMPLE_PATH.test(relPath) &&
    bytes <= TOKEN_MAX_BYTES
  ) {
    return 'tokens';
  }
  if (ext === '.md' || ext === '.mdx' || ext === '.markdown')
    return 'reference';
  if (['.html', '.htm', '.vue', '.svg'].includes(ext)) return 'template';
  if (['.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1'].includes(ext)) {
    return 'script';
  }
  if (
    [
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.woff',
      '.woff2',
      '.ttf',
      '.otf',
      '.mp4',
      '.pdf',
      '.zip',
    ].includes(ext)
  ) {
    return 'asset';
  }
  return 'other';
}

// --- license ----------------------------------------------------------------

/** License family from the first lines of a LICENSE file. */
export function sniffLicense(text: string | undefined): SkillLicense {
  const head = (text ?? '').slice(0, 4000);
  if (/polyform\s+noncommercial/i.test(head)) return 'noncommercial';
  if (/\bMIT\s+License\b/i.test(head)) return 'mit';
  if (/Apache\s+License/i.test(head)) return 'apache-2.0';
  if (/all\s+rights\s+reserved|proprietary/i.test(head)) return 'proprietary';
  return 'unknown';
}

// --- scanning ---------------------------------------------------------------

// lstat, never stat: a symlink shipped inside a SKILL_ROOTS directory must not
// make the loader walk or read files outside the configured root.
function isDirectory(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function safeReadText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** Index the files of a skill directory (bounded depth and count). */
function indexResources(
  dir: string,
  maxFileBytes: number,
): { resources: SkillResource[]; fileCount: number; bytes: number } {
  const resources: SkillResource[] = [];
  let fileCount = 0;
  let bytes = 0;
  let visited = 0;
  const walk = (current: string, rel: string, depth: number): void => {
    if (depth > 8 || visited > 5000) return;
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited++ > 5000) return;
      if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
      const full = join(current, entry);
      const relPath = rel ? `${rel}/${entry}` : entry;
      if (isDirectory(full)) {
        walk(full, relPath, depth + 1);
        continue;
      }
      let size: number;
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue; // never count or read through a link
        size = st.size;
      } catch {
        continue;
      }
      fileCount++;
      bytes += size;
      if (entry === 'SKILL.md' || size > maxFileBytes) continue;
      resources.push({
        path: relPath,
        kind: classifyResource(relPath, size),
        bytes: size,
      });
    }
  };
  walk(dir, '', 0);
  return { resources, fileCount, bytes };
}

/** The license of the skill directory, else of its nearest ancestor up to the
 *  root — a monorepo (VisActor/skills) licenses its nested skills once. */
function readLicense(dir: string, root: string): SkillLicense {
  const stop = resolve(root);
  let current = resolve(dir);
  for (;;) {
    for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE']) {
      const text = safeReadText(join(current, file));
      if (text) return sniffLicense(text);
    }
    if (current === stop || dirname(current) === current) return 'unknown';
    current = dirname(current);
  }
}

function loadSkill(
  dir: string,
  root: string,
  maxFileBytes: number,
): SkillMeta | null {
  const md = safeReadText(join(dir, 'SKILL.md'));
  if (!md) return null;
  const parsed = parseSkillMarkdown(md);
  const name = parsed.name || basename(dir);
  const indexed = indexResources(dir, maxFileBytes);
  return {
    name,
    description: (parsed.description ?? '').slice(0, DESCRIPTION_MAX),
    dir,
    root,
    license: readLicense(dir, root),
    resources: indexed.resources,
    fileCount: indexed.fileCount,
    bytes: indexed.bytes,
  };
}

/** Find every skill under the configured roots. Deterministic: roots in the
 *  configured order, skills sorted by name. A root that is not a directory is
 *  reported in `missingRoots` instead of throwing — a wrong path must not
 *  keep the backend from booting. */
export function scanSkillRoots(
  roots: readonly string[],
  opts: ScanOptions = {},
): ScanResult {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxSkills = opts.maxSkills ?? DEFAULT_MAX_SKILLS;
  const skills: SkillMeta[] = [];
  const missingRoots: string[] = [];
  for (const root of roots) {
    if (!isDirectory(root)) {
      missingRoots.push(root);
      continue;
    }
    const walk = (current: string, depth: number): void => {
      if (skills.length >= maxSkills) return;
      if (isFile(join(current, 'SKILL.md'))) {
        const skill = loadSkill(current, root, maxFileBytes);
        if (skill) skills.push(skill);
        return;
      }
      if (depth >= maxDepth) return;
      let entries: string[];
      try {
        entries = readdirSync(current).sort((a, b) => a.localeCompare(b));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue;
        const full = join(current, entry);
        if (isDirectory(full)) walk(full, depth + 1);
      }
    };
    walk(root, 0);
  }
  skills.sort(
    (a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir),
  );
  return { skills, missingRoots };
}

// --- the style brief --------------------------------------------------------

interface Section {
  heading: string;
  body: string;
}

/** Split the markdown body at level-1..2 headings; level-3+ headings stay
 *  inside their parent section (a `## 颜色` section keeps its `### custom`
 *  subsections). Text before the first heading is ignored. */
export function splitSections(body: string): Section[] {
  const sections: Section[] = [];
  const lines = body.split(/\r?\n/);
  let current: Section | null = null;
  for (const line of lines) {
    const m = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      current = { heading: m[2].trim(), body: '' };
      sections.push(current);
      continue;
    }
    if (current) current.body += line + '\n';
  }
  return sections;
}

/** Prompt order of the style sections: color rules are what a token theme
 *  needs most, typography / shape next, general design guidance last. */
function sectionRank(heading: string): number {
  if (/colou?r|palette|theme|token|配色|色彩|彩色|颜色|色板/i.test(heading)) {
    return 0;
  }
  if (
    /typograph|font|shape|motion|anim|字体|排版|版式|动效|动画|形状/i.test(
      heading,
    )
  ) {
    return 1;
  }
  return 2;
}

/** The brief's per-item character cap, with an explicit truncation mark. A
 *  non-finite or negative budget is clamped to 0 (a negative max used to
 *  slice characters off the END of the text instead of truncating). */
function cap(text: string, max: number): { text: string; cut: boolean } {
  const t = text.trim();
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (t.length <= limit) return { text: t, cut: false };
  return {
    text: t.slice(0, limit).replace(/\s+\S*$/, '') + '\n…[truncated]',
    cut: true,
  };
}

function codeFence(content: string): string {
  const ticks = content.includes('```') ? '````' : '```';
  return `${ticks}\n${content}\n${ticks}`;
}

/** The token files in prompt order: files NAMED token(s) first (the
 *  "source of truth" of a design system), then by size. */
export function tokenFiles(
  skill: Pick<SkillMeta, 'resources'>,
): SkillResource[] {
  const rank = (r: SkillResource) => (/token/i.test(basename(r.path)) ? 0 : 1);
  return skill.resources
    .filter((r) => r.kind === 'tokens')
    .sort(
      (a, b) =>
        rank(a) - rank(b) || a.bytes - b.bytes || a.path.localeCompare(b.path),
    );
}

/** Drop the decorative banner lines of a shared token file (rows of ═ ─ ━
 *  inside its header comment): they cost prompt characters and say nothing.
 *  Lines with words are kept. */
export function stripBannerLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const words = line.replace(/[\s═─━—=*/\\|·]/g, '');
      return words.length > 0 || line.trim() === '';
    })
    .join('\n');
}

/** The design reference of ONE skill for the style_theme prompt: the
 *  description, then token files (the design system's source of truth), the
 *  style sections of SKILL.md, and style-named reference markdown. Each
 *  category gets a share of `maxChars` so token files can never crowd out the
 *  written color rules (or vice versa). '' when the skill carries nothing
 *  style-related. */
export function buildSkillStyleBrief(
  skill: SkillMeta,
  dir: string,
  opts: BriefOptions = {},
): string {
  const maxChars = opts.maxChars ?? DEFAULT_BRIEF_CHARS;
  const perItem = opts.perItemChars ?? DEFAULT_ITEM_CHARS;
  const parts: string[] = [];
  const head = `## Skill: ${skill.name}`;
  parts.push(skill.description ? `${head}\n${skill.description}` : head);
  let used = parts[0].length;

  const push = (block: string, budget: number): boolean => {
    if (used + block.length + 2 > Math.min(maxChars, budget)) return false;
    parts.push(block);
    used += block.length + 2;
    return true;
  };
  const tokensBudget = used + Math.floor(maxChars * TOKEN_SHARE);
  const sectionsBudget = tokensBudget + Math.floor(maxChars * SECTION_SHARE);

  // 1. Token files — the design system's source of truth first.
  for (const file of tokenFiles(skill)) {
    const content = stripBannerLines(safeReadText(join(dir, file.path)));
    if (!content) continue;
    const item = cap(content, Math.min(perItem, tokensBudget - used - 120));
    if (!item.text || item.text.length < 20) continue;
    if (
      !push(
        `### Design tokens: ${file.path}\n${codeFence(item.text)}`,
        tokensBudget,
      )
    ) {
      break;
    }
  }

  // 2. Style sections of SKILL.md — color rules first, then typography /
  //    shape, then general design guidance, each in document order.
  const md = parseSkillMarkdown(safeReadText(join(dir, 'SKILL.md')));
  const sections = splitSections(md.body)
    .map((section, order) => ({ section, order }))
    .filter((s) => STYLE_WORDS.test(s.section.heading))
    .sort(
      (a, b) =>
        sectionRank(a.section.heading) - sectionRank(b.section.heading) ||
        a.order - b.order,
    );
  for (const { section } of sections) {
    const item = cap(
      section.body,
      Math.min(perItem, sectionsBudget - used - 60),
    );
    if (item.text.length < 20) continue;
    if (!push(`### ${section.heading}\n${item.text}`, sectionsBudget)) break;
  }

  // 3. Style-named reference markdown (head only).
  for (const file of skill.resources) {
    if (
      file.kind !== 'reference' ||
      !STYLE_WORDS.test(basename(file.path)) ||
      /(?:^|[/])(?:api|sdk|protocols?|dsl)(?:[/]|\.)/i.test(file.path)
    ) {
      continue;
    }
    const content = safeReadText(join(dir, file.path));
    if (!content) continue;
    const item = cap(content, Math.min(perItem, 2000));
    if (!push(`### Reference: ${file.path}\n${item.text}`, maxChars)) break;
  }

  return parts.length > 1 ? parts.join('\n\n') : '';
}

// skill snake mapper — pure, applied in the controller (protects the
// registry specs).
import type { ScanResult, SkillMeta, SkillResourceKind } from './skill-loader';

export type SkillResourceCounts = Record<SkillResourceKind, number>;

/** One skill as the admin page lists it. */
export interface SkillListItem {
  name: string;
  description: string;
  enabled: boolean;
  license: string;
  dir: string;
  root: string;
  file_count: number;
  bytes: number;
  /** Whether the skill carries any style material for the theme prompt. */
  has_style_guide: boolean;
  resource_counts: SkillResourceCounts;
}

const KINDS: SkillResourceKind[] = [
  'tokens',
  'reference',
  'template',
  'script',
  'asset',
  'other',
];

export function resourceCountsOf(meta: SkillMeta): SkillResourceCounts {
  const counts = {} as SkillResourceCounts;
  for (const kind of KINDS) counts[kind] = 0;
  for (const r of meta.resources) counts[r.kind]++;
  return counts;
}

export function toSkillListItem(
  meta: SkillMeta,
  enabled: ReadonlySet<string>,
  hasStyleGuide: boolean,
): SkillListItem {
  return {
    name: meta.name,
    description: meta.description,
    enabled: enabled.has(meta.name),
    license: meta.license,
    dir: meta.dir,
    root: meta.root,
    file_count: meta.fileCount,
    bytes: meta.bytes,
    has_style_guide: hasStyleGuide,
    resource_counts: resourceCountsOf(meta),
  };
}

export interface SkillListPayload {
  skills: SkillListItem[];
  roots: string[];
  missing_roots: string[];
  guide_chars: number;
}

export function toSkillListPayload(
  scan: ScanResult,
  enabled: ReadonlySet<string>,
  guideChars: number,
  briefOf: (name: string) => string,
): SkillListPayload {
  return {
    skills: scan.skills.map((s) =>
      toSkillListItem(s, enabled, briefOf(s.name) !== ''),
    ),
    roots: [...new Set(scan.skills.map((s) => s.root))],
    missing_roots: scan.missingRoots,
    guide_chars: guideChars,
  };
}

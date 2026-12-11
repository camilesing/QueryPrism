// SkillRegistry — the runtime state of the Agent Skills QueryPrism can plug
// in: the configured roots (env SKILL_ROOTS), the result of the last scan,
// and which discovered skills the administrator enabled as design references
// for the style_theme prompt (style-theme.service).
//
// The enabled set is one deployment-wide list persisted in SystemVariable
// (name `skill.enabled`, type `skill` — a module-internal row the variables
// page never lists). Enabling is opt-in: a freshly configured root shows its
// skills on the admin page and nothing enters a prompt until it is enabled.
//
// Known limitations: the scan is synchronous fs work on the event loop (tens
// of ms for the ~1300 files of the two reference repos) and runs at boot and
// on rescan only, never per request; a skill directory edited on disk is only
// picked up by a rescan; two skills with the same frontmatter name keep the
// first (sorted) directory and the other is dropped with a warning.
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolve } from 'node:path';
import { PrismaService } from '../database/prisma.service';
import {
  buildSkillStyleBrief,
  scanSkillRoots,
  type ScanResult,
  type SkillMeta,
} from './skill-loader';

const ENABLED_KEY = 'skill.enabled';
const ENABLED_TYPE = 'skill';
const DEFAULT_GUIDE_CHARS = 16000;

/** The style guides of one theme round: which skills fed it and their text. */
export interface StyleGuides {
  skills: string[];
  /** Concatenated briefs, '' when no enabled skill carries style material. */
  text: string;
}

@Injectable()
export class SkillRegistry implements OnModuleInit {
  private readonly logger = new Logger(SkillRegistry.name);
  private scanned: ScanResult = { skills: [], missingRoots: [] };
  /** Briefs built once per scan (they re-read a handful of files each). */
  private briefs = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const roots = this.roots();
    if (roots.length === 0) {
      this.logger.log('SKILL_ROOTS is empty — no Agent Skills to load');
      return;
    }
    const result = this.rescan();
    this.logger.log(
      `loaded ${result.skills.length} Agent Skill(s) from ${roots.length} root(s)` +
        (result.missingRoots.length
          ? `; missing roots: ${result.missingRoots.join(', ')}`
          : ''),
    );
  }

  /** The configured roots, absolute, in configured order. */
  roots(): string[] {
    const raw = this.config.get<string>('skill.roots') ?? '';
    return raw
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map((s) => resolve(s));
  }

  /** Walk the roots again. Duplicates by name keep the first directory. */
  rescan(): ScanResult {
    const result = scanSkillRoots(this.roots());
    const seen = new Set<string>();
    const skills: SkillMeta[] = [];
    for (const skill of result.skills) {
      if (seen.has(skill.name)) {
        this.logger.warn(
          `duplicate skill name "${skill.name}": keeping the first, ignoring ${skill.dir}`,
        );
        continue;
      }
      seen.add(skill.name);
      skills.push(skill);
    }
    this.scanned = { skills, missingRoots: result.missingRoots };
    this.briefs = new Map(
      skills.map((s) => [s.name, buildSkillStyleBrief(s, s.dir)]),
    );
    return this.scanned;
  }

  snapshot(): ScanResult {
    return this.scanned;
  }

  get(name: string): SkillMeta | undefined {
    return this.scanned.skills.find((s) => s.name === name);
  }

  /** The cached brief of a skill ('' when it carries no style material). */
  briefOf(name: string): string {
    return this.briefs.get(name) ?? '';
  }

  guideCharBudget(): number {
    const n = this.config.get<number>('skill.styleGuideChars');
    return typeof n === 'number' && Number.isFinite(n) && n > 0
      ? n
      : DEFAULT_GUIDE_CHARS;
  }

  // --- enabled set ----------------------------------------------------------

  async enabledNames(): Promise<string[]> {
    const row = await this.prisma.systemVariable.findUnique({
      where: { name: ENABLED_KEY },
    });
    const value = row?.value;
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : [];
  }

  /** Add / remove one skill and return the persisted list. */
  async setEnabled(name: string, enabled: boolean): Promise<string[]> {
    const next = new Set(await this.enabledNames());
    if (enabled) next.add(name);
    else next.delete(name);
    const list = [...next];
    await this.prisma.systemVariable.upsert({
      where: { name: ENABLED_KEY },
      create: {
        name: ENABLED_KEY,
        type: ENABLED_TYPE,
        varType: 'json',
        value: list,
      },
      update: { value: list },
    });
    return list;
  }

  /** The concatenated briefs of the enabled skills, in enabled order, within
   *  the configured character budget. A skill that is enabled but no longer
   *  on disk (or carries nothing style-related) is silently skipped. */
  async styleGuides(): Promise<StyleGuides> {
    const budget = this.guideCharBudget();
    const parts: string[] = [];
    const skills: string[] = [];
    let used = 0;
    for (const name of await this.enabledNames()) {
      const brief = this.briefOf(name);
      if (!brief) continue;
      if (used + brief.length > budget) {
        const room = budget - used;
        if (room < 400) break;
        parts.push(brief.slice(0, room) + '\n…[truncated]');
        skills.push(name);
        break;
      }
      parts.push(brief);
      skills.push(name);
      used += brief.length + 2;
    }
    return { skills, text: parts.join('\n\n') };
  }
}

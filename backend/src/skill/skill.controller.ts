// SkillController — the admin surface of the Agent Skills the backend can
// plug in (skill/skill-loader + SkillRegistry).
//
// `@Controller('system/skills')`; class-level `@UseGuards(JwtAuthGuard,
// AdminGuard)` — the roots are server paths, so this is uid-1 territory.
//   1. GET  /system/skills            → SkillListPayload (configured roots,
//                                      missing roots, every skill + enabled
//                                      flag)
//   2. POST /system/skills/rescan     → SkillListPayload (walk the roots again)
//   3. PUT  /system/skills/:name      body ToggleSkillDto → { skill, enabled }
//   4. GET  /system/skills/:name      → { skill, resources, brief } — the
//                                      brief is exactly what the theme prompt
//                                      would receive from this skill
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../auth/admin.guard';
import { OperationModule, OperationType } from '../audit/operation.enum';
import { SystemLog } from '../audit/system-log.decorator';
import { ToggleSkillDto } from '../common/dtos/skill.dto';
import { tr } from '../common/i18n/translate';
import { SkillRegistry } from './skill-registry';
import {
  toSkillListItem,
  toSkillListPayload,
  type SkillListPayload,
} from './skill-snake-mapper';

const NAME_MAX = 120;
/** A skill name is a frontmatter value; it only has to be unusable as a
 *  path: no separators, no control characters, not "." / "..". */
const NAME_SHAPE = /^[^/\\\p{Cc}]{1,120}$/u;

@Controller('system/skills')
@UseGuards(JwtAuthGuard, AdminGuard)
export class SkillController {
  constructor(private readonly registry: SkillRegistry) {}

  @Get()
  async list(): Promise<SkillListPayload> {
    return this.payload();
  }

  @Post('rescan')
  @HttpCode(200)
  @SystemLog({
    module: OperationModule.SKILL,
    type: OperationType.SYNC,
    detail: '重新扫描 Agent Skill 目录',
  })
  async rescan(): Promise<SkillListPayload> {
    this.registry.rescan();
    return this.payload();
  }

  @Put(':name')
  @SystemLog({
    module: OperationModule.SKILL,
    type: OperationType.UPDATE,
    detail: '启用/停用 Agent Skill 样式参考',
    resources: (r) => {
      const res = r as { skill?: { name?: string } } | undefined;
      return [{ name: res?.skill?.name ?? undefined, originId: 0 }];
    },
  })
  async toggle(
    @Param('name') name: string,
    @Body() body: ToggleSkillDto,
  ): Promise<{ skill: ReturnType<typeof toSkillListItem>; enabled: string[] }> {
    const meta = this.registry.get(this.skillName(name));
    if (!meta) {
      throw new NotFoundException(tr('skill.not_found', { name }));
    }
    const enabled = await this.registry.setEnabled(meta.name, body.enabled);
    return {
      skill: toSkillListItem(
        meta,
        new Set(enabled),
        this.registry.briefOf(meta.name) !== '',
      ),
      enabled,
    };
  }

  @Get(':name')
  async detail(@Param('name') name: string) {
    const meta = this.registry.get(this.skillName(name));
    if (!meta) {
      throw new NotFoundException(tr('skill.not_found', { name }));
    }
    const enabled = new Set(await this.registry.enabledNames());
    return {
      skill: toSkillListItem(
        meta,
        enabled,
        this.registry.briefOf(meta.name) !== '',
      ),
      resources: meta.resources,
      brief: this.registry.briefOf(meta.name),
    };
  }

  // --- helpers -----------------------------------------------------------

  private async payload(): Promise<SkillListPayload> {
    const enabled = new Set(await this.registry.enabledNames());
    return toSkillListPayload(
      this.registry.snapshot(),
      enabled,
      this.registry.guideCharBudget(),
      (name) => this.registry.briefOf(name),
      this.registry.roots(),
    );
  }

  /** A skill name is a path segment: a short slug, nothing else. */
  private skillName(raw: string): string {
    const name = raw.trim();
    if (
      name.length === 0 ||
      name.length > NAME_MAX ||
      name === '.' ||
      name === '..' ||
      !NAME_SHAPE.test(name)
    ) {
      throw new BadRequestException(tr('skill.not_found', { name }));
    }
    return name;
  }
}

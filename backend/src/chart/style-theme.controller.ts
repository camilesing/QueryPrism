// StyleThemeController — the design-token theme endpoints of the chart style
// layer (chart/style-theme.ts): the stateless AI round, the no-LLM resolve,
// the token whitelist and the workspace's saved themes.
//
// `@Controller('chart/style/themes')`; class-level `@UseGuards(JwtAuthGuard)`
// (themes are workspace data: every member reads, creator / workspace admin /
// uid 1 write — enforced in the service like the chart-style presets).
//   1. POST /generate   body GenerateStyleThemeDto → ThemeOutcome — one
//                       quota-charged LLM round, nothing persisted
//   2. POST /resolve    body ResolveStyleThemeDto → ThemeOutcome — normalize a
//                       hand-edited theme, no LLM round
//   3. GET  /schema     → { properties } — the token whitelist the LLM is offered
//   4. GET  /           → StyleThemeSnake[]
//   5. POST /           body SaveStyleThemeDto → StyleThemeSnake
//   6. PUT  /           body UpdateStyleThemeDto → StyleThemeSnake
//   7. DELETE /:id      → { success: true }
//
// POST routes use `@HttpCode(200)` (NestJS's default for @Post is 201).
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseStrictInt } from '../common/utils/parse-int';
import { tr } from '../common/i18n/translate';
import {
  GenerateStyleThemeDto,
  ResolveStyleThemeDto,
  SaveStyleThemeDto,
  UpdateStyleThemeDto,
} from '../common/dtos/style-theme.dto';
import { THEME_PROPS } from './style-theme';
import { StyleThemeService } from './style-theme.service';
import { toThemeSnake } from './style-theme-snake-mapper';

@Controller('chart/style/themes')
@UseGuards(JwtAuthGuard)
export class StyleThemeController {
  constructor(private readonly themes: StyleThemeService) {}

  @Post('generate')
  @HttpCode(200)
  generate(@Body() body: GenerateStyleThemeDto) {
    return this.themes.generate(
      { instruction: body.instruction, baseTheme: body.base_theme },
      body.model_id,
    );
  }

  @Post('resolve')
  @HttpCode(200)
  resolve(@Body() body: ResolveStyleThemeDto) {
    return this.themes.resolve(body.theme);
  }

  @Get('schema')
  schema() {
    return { properties: THEME_PROPS };
  }

  @Get()
  async list() {
    const rows = await this.themes.list();
    return rows.map(toThemeSnake);
  }

  @Post()
  @HttpCode(200)
  async save(@Body() body: SaveStyleThemeDto) {
    return toThemeSnake(
      await this.themes.create({
        name: body.name,
        theme: body.theme,
        prompt: body.prompt,
        skills: body.skills,
      }),
    );
  }

  @Put()
  async update(@Body() body: UpdateStyleThemeDto) {
    return toThemeSnake(
      await this.themes.update(body.id, {
        name: body.name,
        theme: body.theme,
      }),
    );
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    const parsed = parseStrictInt(id);
    if (parsed === null) {
      throw new BadRequestException(tr('common.id_must_be_int'));
    }
    return this.themes.remove(parsed);
  }
}

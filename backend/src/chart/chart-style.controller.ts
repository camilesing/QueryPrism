// ChartStyleController — the stateless restyle endpoint and the saved style
// presets.
//
// `@Controller('chart/style')` prefix; class-level `@UseGuards(JwtAuthGuard)`.
//   1. POST /restyle            body RestyleChartDto → RestyleOutcome — one
//                               quota-charged LLM round, nothing persisted
//                               (the dashboard editor keeps the style in its
//                               own view JSON; chat records go through
//                               /chat/record/:rid/chart-style)
//   2. GET  /schema?chart_type= → { type, properties } — the whitelist the
//                               LLM is offered
//   3. GET  /presets?chart_type= → ChartStylePresetSnake[]
//   4. POST /presets            body SaveChartStylePresetDto → preset
//   5. PUT  /presets            body UpdateChartStylePresetDto → preset
//   6. DELETE /presets/:id      → { success: true }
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
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseStrictInt } from '../common/utils/parse-int';
import { tr } from '../common/i18n/translate';
import {
  RestyleChartDto,
  SaveChartStylePresetDto,
  UpdateChartStylePresetDto,
} from '../common/dtos/chart-style.dto';
import {
  CHART_STYLE_PROPS,
  fieldsOfChartObject,
  styleFamilyOf,
  type ChartStyleProp,
  type ChartStyleType,
} from './chart-style';
import { ChartStyleService, type RestyleRequest } from './chart-style.service';
import { toPresetSnake } from './chart-style-snake-mapper';

@Controller('chart/style')
@UseGuards(JwtAuthGuard)
export class ChartStyleController {
  constructor(private readonly chartStyle: ChartStyleService) {}

  @Post('restyle')
  @HttpCode(200)
  async restyle(@Body() body: RestyleChartDto) {
    const chart = body.chart;
    const type = typeof chart.type === 'string' ? chart.type : '';
    if (!styleFamilyOf(type)) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    const req: RestyleRequest = {
      type,
      title: typeof chart.title === 'string' ? chart.title : '',
      style: chart.style,
      fields: fieldsOfChartObject(chart),
      rows: objectRows(body.rows),
      instruction: body.instruction,
    };
    return this.chartStyle.restyle(req, body.model_id);
  }

  @Get('schema')
  schema(@Query('chart_type') chartType?: string) {
    const type = (chartType ?? 'column').trim().toLowerCase();
    if (!styleFamilyOf(type)) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    const properties: ChartStyleProp[] = CHART_STYLE_PROPS.filter((p) =>
      p.types.includes(type as ChartStyleType),
    );
    return { type, properties };
  }

  @Get('presets')
  async presets(@Query('chart_type') chartType?: string) {
    const rows = await this.chartStyle.listPresets(chartType);
    return rows.map(toPresetSnake);
  }

  @Post('presets')
  @HttpCode(200)
  async savePreset(@Body() body: SaveChartStylePresetDto) {
    return toPresetSnake(await this.chartStyle.createPreset(body));
  }

  @Put('presets')
  async updatePreset(@Body() body: UpdateChartStylePresetDto) {
    return toPresetSnake(await this.chartStyle.updatePreset(body.id, body));
  }

  @Delete('presets/:id')
  async removePreset(@Param('id') id: string) {
    const parsed = parseStrictInt(id);
    if (parsed === null) {
      throw new BadRequestException(tr('common.id_must_be_int'));
    }
    return this.chartStyle.removePreset(parsed);
  }
}

/** The optional row preview: only object rows are useful (array rows carry
 *  no field names). */
function objectRows(rows: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(rows)) return undefined;
  return rows.filter(
    (r): r is Record<string, unknown> =>
      r != null && typeof r === 'object' && !Array.isArray(r),
  );
}

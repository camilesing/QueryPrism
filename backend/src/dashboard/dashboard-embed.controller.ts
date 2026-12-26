// DashboardEmbedController — the two surfaces of the dashboard embed links
// (an iframe URL to ONE dashboard).
//
// Management (`@Controller('dashboard/embed')`, JwtAuthGuard + WsAdminGuard —
// an embed link publishes dashboard data, so only workspace admins manage
// them, like the embedded assistants). Action-style, POST → 200:
//   1. POST   /list   body { dashboard_id }          → EmbedSnake[] (newest first)
//   2. POST   /       body CreateDashboardEmbedDto   → EmbedSnake
//   3. PUT    /       body UpdateDashboardEmbedDto   → EmbedSnake (id in body)
//   4. DELETE /:id                                   → { success: true }
//
// Public link surface (`@Controller('embed/dashboard')`, no JWT) — the embed
// page's three steps:
//   5. GET  /:token         → { state, name, has_password } (what the gate shows)
//   6. POST /:token/session body { password? } → { access_token, expires_at }
//   7. GET  /:token/content [EmbedTokenGuard] → the dashboard in the
//      load_resource shape with its data refreshed; 404 unless the session
//      belongs to the link in the path.
//   8. POST /:token/query [EmbedTokenGuard] body EmbedQueryDto → the views
//      refreshed with filter values (+ resolved_params)
//   9. POST /:token/filter_options [EmbedTokenGuard] body { name } → the
//      options of one enum filter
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
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WsAdminGuard } from '../auth/ws-admin.guard';
import { OperationModule, OperationType } from '../audit/operation.enum';
import { SystemLog } from '../audit/system-log.decorator';
import { parseStrictInt } from '../common/utils/parse-int';
import { tr } from '../common/i18n/translate';
import {
  CreateDashboardEmbedDto,
  EmbedFilterOptionsDto,
  EmbedQueryDto,
  EmbedSessionDto,
  ListDashboardEmbedDto,
  UpdateDashboardEmbedDto,
} from '../common/dtos/dashboard-embed.dto';
import { DashboardEmbedService } from './dashboard-embed.service';
import {
  EmbedTokenGuard,
  type EmbedRequest,
} from './dashboard-embed-token.guard';
import {
  toEmbedSnake,
  type DashboardEmbedSnake,
} from './dashboard-embed-snake-mapper';

const resource = (r: unknown) => {
  const e = r as { id: number; name: string };
  return [{ name: e.name, originId: e.id }];
};

@Controller('dashboard/embed')
@UseGuards(JwtAuthGuard, WsAdminGuard)
export class DashboardEmbedController {
  constructor(private readonly embeds: DashboardEmbedService) {}

  @Post('list')
  @HttpCode(200)
  async list(
    @Body() body: ListDashboardEmbedDto,
  ): Promise<DashboardEmbedSnake[]> {
    const rows = await this.embeds.list(body.dashboard_id);
    return rows.map(toEmbedSnake);
  }

  @Post()
  @HttpCode(200)
  @SystemLog({
    module: OperationModule.DASHBOARD,
    type: OperationType.CREATE,
    detail: '新建报表嵌入链接',
    resources: resource,
  })
  async create(
    @Body() body: CreateDashboardEmbedDto,
  ): Promise<DashboardEmbedSnake> {
    return toEmbedSnake(await this.embeds.create(body));
  }

  @Put()
  @SystemLog({
    module: OperationModule.DASHBOARD,
    type: OperationType.UPDATE,
    detail: '更新报表嵌入链接',
    resources: resource,
  })
  async update(
    @Body() body: UpdateDashboardEmbedDto,
  ): Promise<DashboardEmbedSnake> {
    return toEmbedSnake(await this.embeds.update(body.id, body));
  }

  @Delete(':id')
  @SystemLog({
    module: OperationModule.DASHBOARD,
    type: OperationType.DELETE,
    detail: '删除报表嵌入链接',
  })
  async remove(@Param('id') id: string): Promise<{ success: true }> {
    const parsed = parseStrictInt(id);
    if (parsed === null) {
      throw new BadRequestException(tr('common.id_must_be_int'));
    }
    return this.embeds.remove(parsed);
  }
}

@Controller('embed/dashboard')
export class DashboardEmbedPublicController {
  constructor(private readonly embeds: DashboardEmbedService) {}

  @Get(':token')
  info(@Param('token') token: string) {
    return this.embeds.info(token);
  }

  @Post(':token/session')
  @HttpCode(200)
  session(@Param('token') token: string, @Body() body: EmbedSessionDto) {
    return this.embeds.createSession(token, body.password);
  }

  @Get(':token/content')
  @UseGuards(EmbedTokenGuard)
  content(@Param('token') token: string, @Req() req: EmbedRequest) {
    // the guard authenticated the session; the service proves the session's
    // link is the one named in the path
    return this.embeds.content(
      req.embed as NonNullable<EmbedRequest['embed']>,
      token,
    );
  }

  @Post(':token/query')
  @HttpCode(200)
  @UseGuards(EmbedTokenGuard)
  query(
    @Param('token') token: string,
    @Req() req: EmbedRequest,
    @Body() body: EmbedQueryDto,
  ) {
    return this.embeds.query(
      req.embed as NonNullable<EmbedRequest['embed']>,
      token,
      body,
    );
  }

  @Post(':token/filter_options')
  @HttpCode(200)
  @UseGuards(EmbedTokenGuard)
  filterOptions(
    @Param('token') token: string,
    @Req() req: EmbedRequest,
    @Body() body: EmbedFilterOptionsDto,
  ) {
    return this.embeds.filterOptions(
      req.embed as NonNullable<EmbedRequest['embed']>,
      token,
      body.name,
    );
  }
}

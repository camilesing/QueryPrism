// DashboardModule — Prisma + Auth for JwtAuthGuard. @SystemLog is just
// SetMetadata read by the global SystemLogInterceptor, so AuditModule isn't
// needed. Service exported for reuse by the MCP
// surface in Phase 7.
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { DatasourceModule } from '../datasource/datasource.module';
import { AuthModule } from '../auth/auth.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import {
  DashboardEmbedController,
  DashboardEmbedPublicController,
} from './dashboard-embed.controller';
import { DashboardEmbedService } from './dashboard-embed.service';
import { EmbedTokenGuard } from './dashboard-embed-token.guard';

@Module({
  imports: [DatabaseModule, AuthModule, DatasourceModule],
  // DashboardEmbedService + EmbedTokenGuard: the iframe embed links of a
  // dashboard (admin CRUD + the public info/session/content surface).
  controllers: [
    DashboardController,
    DashboardEmbedController,
    DashboardEmbedPublicController,
  ],
  providers: [DashboardService, DashboardEmbedService, EmbedTokenGuard],
  exports: [DashboardService],
})
export class DashboardModule {}

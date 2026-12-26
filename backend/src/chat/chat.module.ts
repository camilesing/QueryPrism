// ChatModule — Phase 5 chat surface. Pulls DatasourceService (direct inject,
// not re-exported by LlmModule) + the LLM generators + audit + auth +
// PermissionModule (Phase 11A §111 — RowPermissionService for runtime
// row-permission filter re-gen) + AssistantModule (Phase 11F §109/§68 — the
// AssistantTokenGuard applied to /chat/assistant/start is a provider in
// AssistantModule, exported so it's resolvable here). Prisma is @Global via
// DatabaseModule so not listed. SqlSafetyService is a local provider consumed
// only by ChatService. No circular risk: ChatModule → AssistantModule →
// AuthModule (one direction).
import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatFeedbackController } from './chat-feedback.controller';
import { ChatFeedbackService } from './chat-feedback.service';
import { ChatRecordStyleController } from './chat-record-style.controller';
import { ChatRecordStyleService } from './chat-record-style.service';
import { ChartStyleModule } from '../chart/chart-style.module';
import { ChatService } from './chat.service';
import { InterruptedRecordRecovery } from './record-finish';
import { SqlSafetyService } from './sql-safety.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantModule } from '../assistant/assistant.module';
import { DatasourceModule } from '../datasource/datasource.module';
import { LlmModule } from '../llm/llm.module';
import { AuditModule } from '../audit/audit.module';
import { PermissionModule } from '../permission/permission.module';
import { SemanticModule } from '../semantic/semantic.module';
import { QuotaModule } from '../quota/quota.module';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    AssistantModule,
    DatasourceModule,
    LlmModule,
    AuditModule,
    PermissionModule,
    SemanticModule, // MetaDataImprove M2: effective semantics in runCore
    QuotaModule, // MetaDataImprove M7: per-call LLM character budget
    ChartStyleModule, // chart restyle of a record (ChartStyleService)
  ],
  controllers: [
    ChatController,
    ChatFeedbackController,
    ChatRecordStyleController,
  ],
  providers: [
    ChatService,
    // AssistantOrJwtGuard composes both guards by injection, so they are
    // providers here (AssistantTokenGuard is exported by AssistantModule).
    JwtAuthGuard,
    AssistantOrJwtGuard,
    InterruptedRecordRecovery,
    ChatFeedbackService,
    ChatRecordStyleService,
    SqlSafetyService,
  ],
  exports: [ChatService],
})
export class ChatModule {}

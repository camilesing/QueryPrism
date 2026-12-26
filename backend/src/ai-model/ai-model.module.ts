import { Module } from '@nestjs/common';
import { AiModelController } from './ai-model.controller';
import { AiModelService } from './ai-model.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { LlmModule } from '../llm/llm.module';
import { AssistantModule } from '../assistant/assistant.module';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';

@Module({
  // LlmModule is one-way: AiModelService.testStatus calls back into
  // LlmService.testConnection for a real connectivity probe. LlmModule never
  // imports AiModelModule, so there is no cycle.
  // AssistantModule: AssistantOrJwtGuard (GET /default, /list/by_ws — the
  // type-4 embedded page reads both with the certificate alone) injects the
  // AssistantTokenGuard it exports.
  imports: [DatabaseModule, AuthModule, LlmModule, AssistantModule],
  controllers: [AiModelController],
  providers: [AiModelService, AssistantOrJwtGuard],
  exports: [AiModelService],
})
export class AiModelModule {}

import { Module } from '@nestjs/common';
import { ParameterController } from './parameter.controller';
import { ParameterService } from './parameter.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantModule } from '../assistant/assistant.module';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';

@Module({
  // AssistantModule: AssistantOrJwtGuard (GET /system/parameter/chat) injects
  // the AssistantTokenGuard it exports; JwtAuthGuard comes from AuthModule.
  imports: [DatabaseModule, AuthModule, AssistantModule],
  controllers: [ParameterController],
  providers: [ParameterService, AssistantOrJwtGuard],
  exports: [ParameterService],
})
export class ParameterModule {}

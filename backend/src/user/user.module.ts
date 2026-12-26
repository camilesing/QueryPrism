import { Module } from '@nestjs/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantModule } from '../assistant/assistant.module';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';
import { ImportExportModule } from '../common/import-export/import-export.module';

@Module({
  // AssistantModule: AssistantOrJwtGuard (GET /user/info) injects the
  // AssistantTokenGuard it exports; JwtAuthGuard comes from AuthModule.
  imports: [DatabaseModule, AuthModule, ImportExportModule, AssistantModule],
  controllers: [UserController],
  providers: [UserService, AssistantOrJwtGuard],
  exports: [UserService],
})
export class UserModule {}

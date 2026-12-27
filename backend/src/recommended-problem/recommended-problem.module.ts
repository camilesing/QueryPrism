// recommended-problem.module — Phase 10d cycle 6 §112. Wires
// RecommendedProblemController + RecommendedProblemService. Imports
// DatabaseModule (PrismaService) + AuthModule (JwtAuthGuard). NOT exported —
// the chat pipeline reads DsRecommendedProblem via Prisma directly
// (chat.service.ts generateAndCacheGuessQuestions), not via this HTTP module. This
// module is admin-UI-only at the HTTP layer (RecommendedProblemConfigDialog).
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantModule } from '../assistant/assistant.module';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';
import { RecommendedProblemController } from './recommended-problem.controller';
import { RecommendedProblemService } from './recommended-problem.service';

// AssistantModule: AssistantOrJwtGuard (GET get_datasource_recommended_base)
// injects the AssistantTokenGuard it exports.
@Module({
  imports: [DatabaseModule, AuthModule, AssistantModule],
  controllers: [RecommendedProblemController],
  providers: [RecommendedProblemService, AssistantOrJwtGuard],
})
export class RecommendedProblemModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LlmModule } from '../llm/llm.module';
import { VectorModule } from '../vector/vector.module';
import { ReadinessController } from './readiness.controller';
import { ReadinessService } from './readiness.service';

// Prisma is @Global via DatabaseModule; AuthModule provides the JwtService
// behind the controller's JwtAuthGuard; LlmModule / VectorModule back the two
// capability probes (resolveModel, vector.available).
@Module({
  imports: [AuthModule, LlmModule, VectorModule],
  controllers: [ReadinessController],
  providers: [ReadinessService],
  exports: [ReadinessService],
})
export class ReadinessModule {}

// ChartStyleModule — the restyle endpoint, the saved style presets and the
// ChartStyleService ChatModule reuses for its record-scoped route. Imports
// LlmModule (GeneratorService) + QuotaModule (the restyle round is charged);
// DatabaseModule is global.
import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { QuotaModule } from '../quota/quota.module';
import { AuthModule } from '../auth/auth.module';
import { ChartStyleController } from './chart-style.controller';
import { ChartStyleService } from './chart-style.service';

@Module({
  imports: [LlmModule, QuotaModule, AuthModule],
  controllers: [ChartStyleController],
  providers: [ChartStyleService],
  exports: [ChartStyleService],
})
export class ChartStyleModule {}

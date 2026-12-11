// ChartStyleModule — the restyle endpoint, the saved style presets, the
// design-token themes (StyleTheme) and the ChartStyleService ChatModule reuses
// for its record-scoped route. Imports LlmModule (GeneratorService) +
// QuotaModule (the LLM rounds are charged) + SkillModule (the theme prompt's
// design references); DatabaseModule is global.
import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { QuotaModule } from '../quota/quota.module';
import { AuthModule } from '../auth/auth.module';
import { SkillModule } from '../skill/skill.module';
import { ChartStyleController } from './chart-style.controller';
import { ChartStyleService } from './chart-style.service';
import { StyleThemeController } from './style-theme.controller';
import { StyleThemeService } from './style-theme.service';

@Module({
  imports: [LlmModule, QuotaModule, AuthModule, SkillModule],
  controllers: [ChartStyleController, StyleThemeController],
  providers: [ChartStyleService, StyleThemeService],
  exports: [ChartStyleService, StyleThemeService],
})
export class ChartStyleModule {}

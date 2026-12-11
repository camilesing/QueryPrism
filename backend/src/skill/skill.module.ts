// SkillModule — the Agent Skill registry and its admin routes. Imported by
// ChartStyleModule (the theme prompt reads the enabled skills' guides).
// AuthModule exports JwtModule + JwtAuthGuard for the controller's guards;
// AdminGuard (uid 1) has no dependencies and is provided here, like McpModule.
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminGuard } from '../auth/admin.guard';
import { SkillRegistry } from './skill-registry';
import { SkillController } from './skill.controller';

@Module({
  imports: [AuthModule],
  controllers: [SkillController],
  providers: [SkillRegistry, AdminGuard],
  exports: [SkillRegistry],
})
export class SkillModule {}

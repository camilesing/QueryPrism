// POST /system/readiness — workspace readiness report (semantic-layer dev
// plan M6). JwtAuthGuard at class level and NO WsAdminGuard: any member may
// ask why the workspace cannot answer yet; the report is scoped to the
// caller's oid inside the service. Read-only, so no @SystemLog.
import { Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ReadinessService } from './readiness.service';

@Controller('system/readiness')
@UseGuards(JwtAuthGuard)
export class ReadinessController {
  constructor(private readonly readiness: ReadinessService) {}

  @Post()
  @HttpCode(200)
  check() {
    return this.readiness.check();
  }
}

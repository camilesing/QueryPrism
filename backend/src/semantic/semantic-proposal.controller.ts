// SemanticProposalController — on-demand field-role / enum / metric
// suggestions (`POST /system/semantic/propose`) and their batch accept
// (`POST /system/semantic/propose/accept`).
//
// Workspace admins only: the accept path writes WORKSPACE rows directly and
// files a SemanticChangeRequest for layers the caller does not hold, so it
// must stay behind WsAdminGuard (which runs after JwtAuthGuard).
import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WsAdminGuard } from '../auth/ws-admin.guard';
import {
  SemanticProposalAcceptDto,
  SemanticProposeDto,
} from '../common/dtos/semantic.dto';
import { SemanticProposalService } from './semantic-proposal.service';

@Controller('system/semantic')
@UseGuards(JwtAuthGuard, WsAdminGuard)
export class SemanticProposalController {
  constructor(private readonly proposals: SemanticProposalService) {}

  @Post('propose')
  @HttpCode(200)
  propose(@Body() dto: SemanticProposeDto) {
    return this.proposals.propose(dto.datasource_id, dto.table_name);
  }

  @Post('propose/accept')
  @HttpCode(200)
  accept(@Body() dto: SemanticProposalAcceptDto) {
    return this.proposals.accept(dto.items);
  }
}

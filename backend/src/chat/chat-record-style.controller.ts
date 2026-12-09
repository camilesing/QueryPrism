import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ChartRecordStyleDto } from '../common/dtos/chart-style.dto';
import { parseStrictInt } from '../common/utils/parse-int';
import { tr } from '../common/i18n/translate';
import { ChatRecordStyleService } from './chat-record-style.service';

/** `POST /chat/record/:rid/chart-style` — restyle (LLM) or re-style (known
 *  style) the chart of one record; the server persists it on the record and
 *  returns the updated chart object. Scoped by the caller's workspace and
 *  own records in the service. */
@Controller('chat/record/:rid/chart-style')
@UseGuards(JwtAuthGuard)
export class ChatRecordStyleController {
  constructor(private readonly recordStyle: ChatRecordStyleService) {}

  @Post()
  @HttpCode(200)
  submit(@Param('rid') rid: string, @Body() dto: ChartRecordStyleDto) {
    const id = parseStrictInt(rid);
    if (id === null) {
      throw new BadRequestException(tr('common.id_must_be_int'));
    }
    return this.recordStyle.submit(id, dto);
  }
}

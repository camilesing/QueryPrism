import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ChatFeedbackDto } from '../common/dtos/chat-feedback.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ChatFeedbackService } from './chat-feedback.service';

/** Per-record answer feedback (item 19): `GET` the counts + the caller's own
 *  verdict, `POST` a 👍 / 👎 (re-submit replaces), `DELETE` withdraw it. All
 *  three are scoped by the caller's workspace and own records in the service;
 *  a record of another workspace is a 404. */
@Controller('chat/record/:rid/feedback')
@UseGuards(JwtAuthGuard)
export class ChatFeedbackController {
  constructor(private readonly feedback: ChatFeedbackService) {}

  @Get()
  view(@Param('rid') rid: string) {
    return this.feedback.view(+rid);
  }

  // 200, not Nest's 201: a submit is an idempotent upsert (re-submit
  // replaces the verdict), so it is not strictly "created".
  @Post()
  @HttpCode(200)
  submit(@Param('rid') rid: string, @Body() dto: ChatFeedbackDto) {
    return this.feedback.submit(+rid, dto);
  }

  @Delete()
  remove(@Param('rid') rid: string) {
    return this.feedback.remove(+rid);
  }
}

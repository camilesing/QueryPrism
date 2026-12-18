// POST /system/download-fail-info. The import surfaces (semantic /
// custom-prompt Uploader) hand the frontend `error_excel_filename`; the
// "download failure list" button posts that filename back here.
//
// Any signed-in member may import (semantic rows are written only where the
// actor may edit that layer), so the download stays at JwtAuthGuard. Known
// limitation: the filename is the only credential — it is generated
// server-side (prefix + timestamp + 32 random bits) and resolved strictly
// inside the configured directory, but a filename learned by another member
// of the same deployment downloads that file.
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { IsNotEmpty, IsString } from 'class-validator';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { tr } from '../i18n/translate';
import { ImportErrorFileService } from './import-error-file.service';

/** class-validator DTO: a raw interface body skips the global ValidationPipe. */
export class DownloadFailInfoDto {
  @IsString()
  @IsNotEmpty()
  file!: string;
}

@Controller('system')
@UseGuards(JwtAuthGuard)
export class DownloadFailInfoController {
  constructor(private readonly files: ImportErrorFileService) {}

  @Post('download-fail-info')
  @HttpCode(200)
  async download(
    @Body() body: DownloadFailInfoDto,
    @Res() res: Response,
  ): Promise<void> {
    if (!body?.file) {
      // The pipe rejects a missing/empty field with a 400 of its own; this
      // covers a direct call (spec) that bypassed it.
      throw new BadRequestException(tr('common.file_required'));
    }
    const path = await this.files.resolveDownload(body.file);
    res.download(path, body.file);
  }
}

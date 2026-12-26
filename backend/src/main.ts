import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { I18nService } from 'nestjs-i18n';
import { AppModule } from './app.module';
import { AssistantService } from './assistant/assistant.service';
import { setI18n } from './common/i18n/translate';
import { useBodyParsers } from './common/body-parser';
import { buildCorsOptions } from './common/cors-options';

async function bootstrap() {
  // Nest's own body parsers are replaced by useBodyParsers (below): their
  // failures must surface as translated 4xx, not as Nest's catch-all rewrite
  // (MCPR-03 / FUZZ-03).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  // Wire the i18n facade so tr() works everywhere without DI.
  setI18n(app.get(I18nService));
  const config = app.get(ConfigService);
  // Without this Nest never calls the lifecycle hooks on SIGTERM/SIGINT, so
  // the modules that implement onModuleDestroy / onApplicationShutdown
  // (Prisma disconnect, metadata-sync scheduler stop, regression queue) were
  // dead code and in-flight work was cut off without cleanup.
  app.enableShutdownHooks();

  // 动态CORS: 静态 admin 前端 URL + 各 Assistant.domain 字段 (embedded 页面
  // 所在域). AssistantService.listAllowedOrigins 60s 缓存, mutation 清缓存.
  // 无 Origin 头 (同源/非浏览器) 一律放行; 查询失败 fail-closed.
  const assistantService = app.get(AssistantService);
  const frontendUrl = config.get<string>('frontendUrl');
  // The Vite dev origin is trusted outside production only: CORS runs with
  // credentials, so in production anything served from that port on a
  // visitor's machine would otherwise be a trusted origin of the API.
  const isProduction = config.get<string>('nodeEnv') === 'production';
  const staticOrigins = [
    frontendUrl,
    isProduction ? undefined : 'http://localhost:5173',
  ].filter((o): o is string => typeof o === 'string' && o.length > 0);
  // Origin policy + the pinned header / method lists: cors-options.ts.
  app.enableCors(
    buildCorsOptions({
      staticOrigins,
      isOriginAllowed: (origin) => assistantService.isOriginAllowed(origin),
    }),
  );

  // Behind a reverse proxy set TRUST_PROXY so req.ip is the client the proxy
  // reported; without it the socket address is recorded and a forged
  // X-Forwarded-For changes nothing (the audit IP, SECX-05).
  const trustProxy = config.get<string>('trustProxy');
  if (trustProxy) {
    app.set(
      'trust proxy',
      /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
    );
  }

  // Phase 9: frontend expects `/api/v1`.
  app.setGlobalPrefix('api/v1');

  // JSON-RPC clients talk to `/api/v1/mcp`; a body that is not JSON must
  // answer with the protocol's own parse error (-32700), not the body
  // parser's text. This parser is mounted BEFORE useBodyParsers' (Express
  // walks the stack in order and the first parser marks the body as read)
  // with a 1mb limit of its own; a body over THAT limit is handed on as a
  // raw body-parser error and the global filter answers 413.
  const parseMcpJson = express.json({ limit: '1mb' });
  const mcpJsonBody = (req: Request, res: Response, next: NextFunction) =>
    parseMcpJson(req, res, next);
  app.use(
    '/api/v1/mcp',
    mcpJsonBody,
    // Error middleware (4 args): only reached when the parser above failed.
    (
      err: Error & { status?: number; type?: string },
      _req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (err.type === 'entity.parse.failed' || err.status === 400) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      next(err);
    },
  );

  // JSON + urlencoded for every other route (Nest's own registration is off).
  useBodyParsers(app);

  // Note: ValidationPipe / TransformInterceptor / HttpExceptionFilter are
  // registered via APP_PIPE / APP_INTERCEPTOR / APP_FILTER in AppModule so
  // they also apply to unit/e2e tests that build the app through the DI container.

  const port = config.get<number>('port') ?? 3000;
  await app.listen(port);
  Logger.log(
    `Application running on http://localhost:${port}/api/v1`,
    'Bootstrap',
  );
}
void bootstrap();

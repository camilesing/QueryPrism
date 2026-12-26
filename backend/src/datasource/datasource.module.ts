import { Module } from '@nestjs/common';
import { DatasourceController } from './datasource.controller';
import { TableRelationController } from './table-relation.controller';
import { DatasourceService } from './datasource.service';
import { ExcelStoreService } from './excel-store.service';
import { DbConnectorFactory } from './db-connector/db-connector.factory';
import { TableRelationSuggestService } from './table-relation-suggest.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { QuotaModule } from '../quota/quota.module';
import { AssistantModule } from '../assistant/assistant.module';
import { AssistantOrJwtGuard } from '../auth/assistant-or-jwt.guard';

// AuthModule is imported so the class-level @UseGuards(JwtAuthGuard) on both
// controllers can resolve JwtService (AuthModule exports JwtModule). §90.
// QuotaModule supplies the QueryCacheService behind execSql's M7 guards.
// AssistantModule: AssistantOrJwtGuard (GET /datasource/list, POST
// /datasource/getTables/:id) injects the AssistantTokenGuard it exports.
@Module({
  imports: [DatabaseModule, AuthModule, QuotaModule, AssistantModule],
  controllers: [DatasourceController, TableRelationController],
  providers: [
    DatasourceService,
    AssistantOrJwtGuard,
    DbConnectorFactory,
    ExcelStoreService,
    TableRelationSuggestService,
  ],
  exports: [DatasourceService, DbConnectorFactory, ExcelStoreService],
})
export class DatasourceModule {}

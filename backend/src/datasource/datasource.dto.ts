// class-validator DTOs for the datasource controller bodies. The global
// I18nValidationPipe (whitelist + transform) only validates class metatypes —
// a plain interface body reached the services raw and turned malformed input
// into Prisma TypeErrors (500) instead of 400.
//
// Known limitation: the two BARE-ARRAY bodies (POST /chooseTables/:id and
// /table_relation/save) are not validated by the pipe (it skips Array
// metatypes); the services check those shapes themselves (syncTable only
// persists names that exist live, normalizeTableRelation validates cells).
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/** One selected table of a datasource (create+choose flow, chooseTables). */
export class DatasourceTableDto {
  @IsString()
  @IsNotEmpty()
  table_name!: string;

  @IsOptional()
  @IsString()
  table_comment?: string | null;
}

/** Body for POST /check + /getTablesByConf + /getSchemaByConf. */
export class DatasourceConfDto {
  @IsString()
  @IsNotEmpty()
  type!: string;

  /** Frontend-encrypted connection config (null for Excel datasources). */
  @IsOptional()
  @IsString()
  configuration: string | null = null;
}

/** Body for POST /add. */
export class CreateDatasourceDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsString()
  @IsNotEmpty()
  type!: string;

  @IsOptional()
  @IsString()
  configuration?: string | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DatasourceTableDto)
  tables?: DatasourceTableDto[];
}

/** Body for POST /update (carries id in the body). */
export class UpdateDatasourceDto {
  @IsInt()
  @Min(1)
  id!: number;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  configuration?: string | null;

  @IsOptional()
  @IsString()
  status?: string;
}

/** Body for POST /editTable and /editField — only `checked` and
 *  `custom_comment` are persisted. */
export class DatasourceEditDto {
  @IsInt()
  @Min(1)
  id!: number;

  @IsOptional()
  @IsString()
  custom_comment?: string | null;

  @IsOptional()
  @IsBoolean()
  checked?: boolean;
}

/** Body for POST /fieldList/:id. */
export class DatasourceFieldListDto {
  @IsOptional()
  @IsString()
  fieldName?: string;
}

class PreviewTableRefDto {
  @IsInt()
  @Min(1)
  id!: number;
}

/** Body for POST /previewData/:id. `table` is REQUIRED: @ValidateNested
 *  alone let a body without it through, and the service's body.table.id was
 *  a TypeError 500 (PREVIEW-500). */
export class DatasourcePreviewDataDto {
  @IsObject()
  @ValidateNested()
  @Type(() => PreviewTableRefDto)
  table!: PreviewTableRefDto;

  @IsOptional()
  @IsArray()
  fields?: unknown[];
}

class ImportFieldDto {
  @IsString()
  @IsNotEmpty()
  fieldName!: string;

  /** Checked against the importer's VALID_TYPES in ExcelStoreService. */
  @IsString()
  @IsNotEmpty()
  fieldType!: string;
}

class ImportSheetDto {
  @IsString()
  @IsNotEmpty()
  sheetName!: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportFieldDto)
  fields!: ImportFieldDto[];
}

/** Body for POST /importToDb (the previewed Excel import). */
export class DatasourceImportToDbDto {
  @IsOptional()
  @IsString()
  filePath?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportSheetDto)
  sheets?: ImportSheetDto[];
}

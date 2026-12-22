import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsNotEmpty,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class SemanticEnumValueDto {
  @IsString()
  @IsNotEmpty()
  value!: string;

  @IsOptional()
  @IsString()
  label?: string;
}

/** Body for `PUT /system/semantic` (MetaDataImprove M2). The scope decides
 *  the write path: the actor's own layer (PERSONAL / admin on WORKSPACE /
 *  uid 1 on GLOBAL) applies directly with a new version; anything else
 *  becomes a pending SemanticChangeRequest for that layer's admin. */
export class SemanticUpsertDto {
  @IsIn(['table', 'field'])
  entity_type!: 'table' | 'field';

  @IsIn(['GLOBAL', 'WORKSPACE', 'PERSONAL'])
  scope!: 'GLOBAL' | 'WORKSPACE' | 'PERSONAL';

  @IsInt()
  @Min(1)
  datasource_id!: number;

  @IsString()
  @IsNotEmpty()
  table_name!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  field_name?: string;

  @IsOptional()
  @IsIn(['metric', 'dimension', 'time', 'other'])
  role?: 'metric' | 'dimension' | 'time' | 'other';

  @IsString()
  @IsNotEmpty()
  meaning!: string;

  /** Business synonyms used by table-recall keyword expansion only. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  aliases?: string[];

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SemanticEnumValueDto)
  enum_values?: SemanticEnumValueDto[];

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  note?: string;
}

/** Body for `PUT /system/semantic/request/review`. */
export class SemanticReviewDto {
  @IsInt()
  @Min(1)
  id!: number;

  @IsBoolean()
  approve!: boolean;

  @IsOptional()
  @IsString()
  review_note?: string;
}

/** Body for `POST /system/semantic/propose`. */
export class SemanticProposeDto {
  @IsInt()
  @Min(1)
  datasource_id!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  table_name!: string;
}

/** One accepted suggestion in `POST /system/semantic/propose/accept`. */
export class SemanticProposalItemDto {
  @IsInt()
  @Min(1)
  datasource_id!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  table_name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  field_name!: string;

  @IsIn(['role', 'enum', 'metric'])
  kind!: 'role' | 'enum' | 'metric';

  @IsOptional()
  @IsIn(['metric', 'dimension', 'time', 'other'])
  role?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  enum_values?: string[];

  /** Field semantics need a meaning; defaults to the column comment. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  meaning?: string;

  @IsOptional()
  @IsIn(['WORKSPACE', 'GLOBAL', 'PERSONAL'])
  scope?: 'WORKSPACE' | 'GLOBAL' | 'PERSONAL';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  metric_name?: string;

  @IsOptional()
  @IsIn(['SUM', 'AVG', 'MAX', 'MIN', 'COUNT', 'COUNT_DISTINCT'])
  aggregation?: string;
}

/** Body for `POST /system/semantic/import_ossie` (semantic-layer plan M5): the
 *  Apache Ossie semantic-model document as YAML text, imported into a datasource. */
export class SemanticOssieImportDto {
  @IsInt()
  @Min(1)
  datasource_id!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2_000_000)
  yaml!: string;
}

/** Body for `POST /system/semantic/propose/accept`. */
export class SemanticProposalAcceptDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SemanticProposalItemDto)
  items!: SemanticProposalItemDto[];
}

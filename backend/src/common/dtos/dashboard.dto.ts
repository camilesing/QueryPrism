import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Body of `POST /dashboard/query_views` — re-run the stored SQL of (a subset
 *  of) a dashboard's views with filter values. The SQL comes from the stored
 *  canvas, never from the client; `params` is keyed by filter name. */
export class DashboardQueryViewsDto {
  @IsInt()
  id!: number;

  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  component_ids?: string[];
}

/** Body of `POST /dashboard/test_sql` — the SQL editor's Run: a client-written
 *  read-only statement against a datasource of the caller's workspace, with the
 *  dashboard's filter definitions (for `{{param}}`) and the current values.
 *  Any signed-in member may call it: the statement goes through the same
 *  read-only + checked-tables validator as every other dashboard SQL. */
export class DashboardTestSqlDto {
  @IsInt()
  datasource!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50000)
  sql!: string;

  // typed `unknown` on purpose: the global pipe transforms with implicit
  // conversion, and a property reflected as `Array` turns every filter object
  // into []; validated by @IsArray here and by normalizeFilters in the service
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  filters?: unknown;

  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  limit?: number;
}

/** Body of `POST /dashboard/filter_options` — the options of one enum filter
 *  of a dashboard (its static list, or its stored option SQL executed). */
export class DashboardFilterOptionsDto {
  @IsInt()
  id!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  name!: string;
}

import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Body of `POST /dashboard/embed/list`. */
export class ListDashboardEmbedDto {
  @IsInt()
  dashboard_id!: number;
}

/** Body of `POST /dashboard/embed` — a link to ONE dashboard of the caller's
 *  workspace. `password` is optional (a link without one is readable by anyone
 *  holding the URL); `expires_at` is an ISO datetime or null (never);
 *  `domain` is an optional comma / semicolon list of parent-page origins. */
export class CreateDashboardEmbedDto {
  @IsInt()
  dashboard_id!: number;

  @IsString()
  @Length(1, 64)
  name!: string;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  domain?: string;

  // null clears the expiry ("never"); IsOptional lets null skip the check.
  @IsOptional()
  @IsISO8601()
  expires_at?: string | null;
}

/** Body of `PUT /dashboard/embed` — only the named fields change. A new
 *  password, `clear_password`, a new whitelist or expiry, and disabling the
 *  link invalidate already-issued sessions. */
export class UpdateDashboardEmbedDto {
  @IsInt()
  id!: number;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  password?: string;

  @IsOptional()
  @IsBoolean()
  clear_password?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  domain?: string;

  @IsOptional()
  @IsISO8601()
  expires_at?: string | null;

  @IsOptional()
  @IsIn(['active', 'disabled'])
  status?: 'active' | 'disabled';
}

/** Body of `POST /embed/dashboard/:token/session`. */
export class EmbedSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  password?: string;
}

/** Body of `POST /embed/dashboard/:token/query` — the embed page's filter
 *  refresh: the link's dashboard is re-queried with these values (the stored
 *  option SQL / view SQL never leaves the server). */
export class EmbedQueryDto {
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  component_ids?: string[];
}

/** Body of `POST /embed/dashboard/:token/filter_options`. */
export class EmbedFilterOptionsDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  name!: string;
}

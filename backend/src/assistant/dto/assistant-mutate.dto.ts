import { Allow, IsBoolean, IsInt, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';

/** The frontend reuses one form for create + update and sends `id: ''` on
 *  create; normalise the blank id to undefined so create bodies validate. */
const blankToUndefined = ({ value }: { value: unknown }): unknown =>
  value === '' || value === null ? undefined : value;

/** POST/PUT /system/assistant body (snake_case wire shape). `configuration`
 *  is a JSON STRING (the frontend JSON.stringify's it); `custom_model` is an
 *  opaque JSON blob the service validates itself. */
export class AssistantMutateDto {
  @IsOptional()
  @Transform(blankToUndefined)
  @IsInt()
  id?: number;

  @IsString()
  name!: string;

  @IsInt()
  type!: number;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  configuration?: string | null;

  @IsOptional()
  @IsString()
  domain?: string | null;

  @IsOptional()
  @IsBoolean()
  enable_custom_model?: boolean;

  @Allow()
  custom_model?: unknown;

  @IsOptional()
  @IsString()
  status?: string;
}

/** POST/PUT /system/embedded body. `name` is required; `id` is present on
 *  update; `type` is optional (the service forces 4 on create and ignores it
 *  on update — the embedded route is type-4-only by definition). */
export class EmbeddedMutateDto {
  @IsOptional()
  @Transform(blankToUndefined)
  @IsInt()
  id?: number;

  @IsString()
  name!: string;

  @IsOptional()
  @IsString()
  domain?: string | null;

  @IsOptional()
  @IsInt()
  type?: number;

  @IsOptional()
  @IsString()
  configuration?: string | null;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsBoolean()
  enable_custom_model?: boolean;

  @Allow()
  custom_model?: unknown;
}

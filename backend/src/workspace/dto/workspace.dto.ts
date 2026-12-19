import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
} from 'class-validator';
import { Transform } from 'class-transformer';

/** The frontend reuses one `workspaceForm = {name, id}` reactive for
 *  create + update and sends `id: ''` on create (ignored) and a number on
 *  update; normalise the blank id to undefined so create bodies validate. */
const blankToUndefined = ({ value }: { value: unknown }): unknown =>
  value === '' || value === null ? undefined : value;

/** POST/PUT /system/workspace body. */
export class WorkspaceMutateDto {
  @IsOptional()
  @Transform(blankToUndefined)
  @IsInt()
  id?: number;

  @IsString()
  name!: string;

  @IsOptional()
  @IsString()
  description?: string | null;
}

/** POST /system/workspace/uws — bulk-add bindings. `oid`/`weight` are admin
 *  only; non-admins are forced to the current workspace / ordinary member. */
export class UwsCreateDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsInt({ each: true })
  uid_list!: number[];

  @IsOptional()
  @IsInt()
  oid?: number;

  @IsOptional()
  @IsInt()
  weight?: number;
}

/** PUT /system/workspace/uws — single-user weight toggle (system admin only).
 *  `uid` is singular, NOT uid_list. */
export class UwsUpdateDto {
  @IsInt()
  uid!: number;

  @IsInt()
  oid!: number;

  @IsInt()
  weight!: number;
}

/** DELETE /system/workspace/uws — bulk-remove; admin without `oid` removes
 *  ALL bindings (system-wide). */
export class UwsDeleteDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsInt({ each: true })
  uid_list!: number[];

  @IsOptional()
  @IsInt()
  oid?: number;
}

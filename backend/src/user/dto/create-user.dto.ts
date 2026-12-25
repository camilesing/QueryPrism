import {
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';

// The frontend (User.vue) sends {account, email, name, oid, status, oid_list,
// system_variables} — no password (the initial password applies). status is Int (1/0 from el-switch);
// origin is set by backend (0=local for self-created); name is the display
// name (null → frontend fallback to account).
export const USER_STATUS = [0, 1] as const;

export class CreateUserDto {
  @IsString()
  @IsNotEmpty()
  account!: string;

  // The admin form (User.vue addTerm) never sends a password — a new user
  // starts from the default initial password (DEFAULT_PWD). Optional so that
  // form creates the user instead of failing with 400.
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  password?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  // The form sends 0 for "no workspace picked" (defaultForm.oid): the service
  // then falls back to the first oid_list entry, else the creator's own
  // workspace, so the user always lands in an existing one.
  @IsOptional()
  @IsInt()
  oid?: number;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  oid_list?: number[];

  @IsOptional()
  @IsIn(USER_STATUS)
  status?: number;

  @IsOptional()
  @IsString()
  language?: string;

  // Json blob (variable overrides) — permissive, deep structure not validated
  // (§38: @IsObject rejects arrays; this field is an array of
  // {variableId, variableValues, variableValue}, so just @IsOptional).
  @IsOptional()
  system_variables?: unknown;
}

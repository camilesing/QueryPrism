import { IsInt, IsNotEmpty, IsOptional, IsString, Max } from 'class-validator';

/** Body for POST /execSql/:id — runs a read-only SQL statement (the service
 *  clamps `limit` to the workspace's quota.max_rows). */
export class ExecSqlDto {
  @IsString()
  @IsNotEmpty()
  sql!: string;

  @IsOptional()
  @IsInt()
  @Max(10000)
  limit?: number;
}

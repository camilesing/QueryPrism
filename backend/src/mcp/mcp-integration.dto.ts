// class-validator DTO for the MCP integration admin routes. The global
// I18nValidationPipe skips plain interfaces, so a raw body reached the service
// (an unvalidated name/status); the :id params go through ParseIntPipe.
import { IsIn, IsInt, IsOptional, IsString, MaxLength } from 'class-validator';

/** Body for POST / PUT /system/mcp-integration (id is present on update). */
export class McpIntegrationMutateDto {
  /** Update only: the integration id (the frontend sends it in the body). */
  @IsOptional()
  @IsInt()
  id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @IsOptional()
  @IsIn(['active', 'disabled'])
  status?: string;
}

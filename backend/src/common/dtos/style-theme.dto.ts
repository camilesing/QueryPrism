import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
} from 'class-validator';

/** Body for `POST /chart/style/themes/generate`: the natural-language
 *  request, an optional theme to refine (a prior draft) and an optional
 *  model override. One quota-charged LLM round; nothing is persisted. */
export class GenerateStyleThemeDto {
  @IsString()
  @Length(1, 500)
  instruction!: string;

  // Typed `unknown` on purpose (see RestyleChartDto.rows).
  @IsOptional()
  @IsObject()
  base_theme?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  model_id?: number;
}

/** Body for `POST /chart/style/themes/resolve`: normalize a (hand-edited)
 *  theme and resolve it for every chart type — no LLM round. */
export class ResolveStyleThemeDto {
  @IsObject()
  theme!: Record<string, unknown>;
}

/** Body for `POST /chart/style/themes`: save a theme under a name. `prompt`
 *  keeps the instruction that produced it; `skills` the skill names whose
 *  guides informed the round. */
export class SaveStyleThemeDto {
  @IsString()
  @Length(1, 64)
  @Matches(/\S/, { message: 'name must not be blank' })
  name!: string;

  @IsObject()
  theme!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @Length(1, 500)
  prompt?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16)
  @IsString({ each: true })
  skills?: string[];
}

/** Body for `PUT /chart/style/themes`. */
export class UpdateStyleThemeDto {
  @IsInt()
  id!: number;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  @Matches(/\S/, { message: 'name must not be blank' })
  name?: string;

  @IsOptional()
  @IsObject()
  theme?: Record<string, unknown>;
}

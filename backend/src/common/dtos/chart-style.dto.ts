import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
// The chart-type vocabulary, repeated here because common/ must not import a
// business module (eslint no-restricted-imports). The service validates the
// type again against chart/chart-style — this list is only a first filter.
const CHART_STYLE_TYPES = ['table', 'bar', 'column', 'line', 'pie'] as const;

/** Body for `POST /chart/style/restyle` (stateless): the chart as the
 *  caller holds it, the natural-language request, and an optional preview of
 *  the plotted rows (array of objects — the dashboard editor sends what it
 *  already rendered; a chat record is restyled through its own route, where
 *  the server loads the rows itself). */
export class RestyleChartDto {
  @IsObject()
  chart!: Record<string, unknown>;

  @IsString()
  @Length(1, 500)
  instruction!: string;

  // Typed `unknown` on purpose: the global pipe converts with
  // enableImplicitConversion, and an `unknown[]` / `T[]` design type turns
  // every element object into `[]` (Array(obj)). The controller filters the
  // validated array down to its object rows.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  rows?: unknown;

  @IsOptional()
  @IsInt()
  model_id?: number;
}

/** Body for `POST /chart/style/presets`: save a style under a name so it
 *  can be re-applied to later charts of the same type. */
export class SaveChartStylePresetDto {
  @IsString()
  @Length(1, 64)
  @Matches(/\S/, { message: 'name must not be blank' })
  name!: string;

  @IsIn(CHART_STYLE_TYPES)
  chart_type!: (typeof CHART_STYLE_TYPES)[number];

  @IsObject()
  style!: Record<string, unknown>;
}

/** Body for `PUT /chart/style/presets`. */
export class UpdateChartStylePresetDto {
  @IsInt()
  id!: number;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  @Matches(/\S/, { message: 'name must not be blank' })
  name?: string;

  @IsOptional()
  @IsIn(CHART_STYLE_TYPES)
  chart_type?: (typeof CHART_STYLE_TYPES)[number];

  @IsOptional()
  @IsObject()
  style?: Record<string, unknown>;
}

/** Body for `POST /chat/record/:rid/chart-style`: `instruction` asks the
 *  model for a restyle (one quota-charged LLM round); `style` / `type` /
 *  `title` apply a known style instead (a manual edit or a saved preset), and
 *  `theme_id` applies a saved design-token theme (resolved for the record's
 *  chart type; exclusive with `style`). The server owns the record: it
 *  normalizes, persists and returns the updated chart object. */
export class ChartRecordStyleDto {
  @IsOptional()
  @IsString()
  @Length(1, 500)
  instruction?: string;

  @IsOptional()
  @IsObject()
  style?: Record<string, unknown>;

  @IsOptional()
  @IsIn(CHART_STYLE_TYPES)
  type?: (typeof CHART_STYLE_TYPES)[number];

  // A title that is SENT replaces the current one, even an empty one (the
  // panel's title input can clear it); an absent title keeps it. 400s only
  // on a too-long value, so a chart without a title stays stylable.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsInt()
  theme_id?: number;

  @IsOptional()
  @IsInt()
  model_id?: number;
}

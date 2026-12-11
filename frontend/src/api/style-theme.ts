import { request } from '@/utils/request'

/** The chart types a theme resolves to (the backend chart-style vocabulary;
 *  repeated here because api/ must not import components/). */
export type ThemeChartStyleType = 'table' | 'bar' | 'column' | 'line' | 'pie'

/** A design-token theme (backend chart/style-theme.ts). */
export interface StyleTheme {
  colors: {
    background: string
    surface?: string
    text: string
    muted?: string
    faint?: string
    grid?: string
    data: string[]
    hero?: string
    positive?: string
    negative?: string
  }
  typography?: {
    fontFamily?: string
    titleSize?: number
    labelSize?: number
    valueWeight?: number
  }
  shape?: {
    cardRadius?: number
    barRadius?: number
    lineWidth?: number
    markerSize?: number
    donutHole?: number
  }
  chart?: {
    background?: string
    gridVisible?: boolean
    labels?: boolean
    legendPosition?: 'top' | 'bottom' | 'left' | 'right'
    stacked?: boolean
    smooth?: boolean
  }
  dashboard?: { background?: string }
}

export type ThemeWarning = 'text_low_contrast' | 'muted_low_contrast' | 'data_low_contrast'

/** What one theme round (or a resolve) decided. `resolved_styles` is the
 *  ChartStyle per chart type — the server owns the mapping. */
export interface ThemeOutcome {
  name: string
  theme: StyleTheme
  warnings: ThemeWarning[]
  resolved_styles: Partial<Record<ThemeChartStyleType, Record<string, unknown>>>
  skills: string[]
}

/** A saved theme (GET /chart/style/themes). `can_write` hides edit / delete
 *  for themes of other members. */
export interface StyleThemeRow extends ThemeOutcome {
  id: number
  prompt: string | null
  create_by: number
  can_write: boolean
  create_time: number
  update_time: number
}

export const styleThemeApi = {
  /** One quota-charged LLM round: a natural-language request (+ an optional
   *  draft to refine) → a theme. Nothing is persisted here. */
  generate: (data: {
    instruction: string
    base_theme?: StyleTheme
    model_id?: number
  }): Promise<ThemeOutcome> => request.post('/chart/style/themes/generate', data),
  /** Normalize a hand-edited theme and resolve it for every chart type —
   *  no LLM round. */
  resolve: (theme: StyleTheme): Promise<ThemeOutcome> =>
    request.post('/chart/style/themes/resolve', { theme }),
  list: (): Promise<StyleThemeRow[]> =>
    request.get('/chart/style/themes', { requestOptions: { silent: true } }),
  save: (data: {
    name: string
    theme: StyleTheme
    prompt?: string
    skills?: string[]
  }): Promise<StyleThemeRow> => request.post('/chart/style/themes', data),
  remove: (id: number): Promise<{ success: true }> => request.delete(`/chart/style/themes/${id}`),
}

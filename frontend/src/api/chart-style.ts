import { request } from '@/utils/request'

/** The chart types the style layer knows (backend chart/chart-style.ts). */
export type ChartStyleTypeApi = 'table' | 'bar' | 'column' | 'line' | 'pie'

/** What one AI restyle round decided (POST /chart/style/restyle). `style` is
 *  typed loosely (an interface has no index signature): the StylePanel runs
 *  it through resolveChartStyle before drawing. */
export interface RestyleOutcome {
  type: ChartStyleTypeApi
  title: string
  style: object
}

/** A saved style (GET /chart/style/presets). `can_write` hides edit / delete
 *  for presets of other members. */
export interface ChartStylePreset {
  id: number
  name: string
  chart_type: ChartStyleTypeApi
  style: Record<string, unknown>
  create_by: number
  can_write: boolean
  create_time: number
  update_time: number
}

export const chartStyleApi = {
  /** One quota-charged LLM round: the chart + a natural-language request →
   *  the properties to change. Nothing is persisted here. */
  restyle: (data: {
    chart: Record<string, unknown>
    instruction: string
    rows?: unknown[]
    model_id?: number
  }): Promise<RestyleOutcome> => request.post('/chart/style/restyle', data),
  schema: (chartType: ChartStyleTypeApi): Promise<{ type: string; properties: unknown[] }> =>
    request.get('/chart/style/schema', {
      params: { chart_type: chartType },
      requestOptions: { silent: true },
    }),
  presets: (chartType: ChartStyleTypeApi): Promise<ChartStylePreset[]> =>
    request.get('/chart/style/presets', {
      params: { chart_type: chartType },
      requestOptions: { silent: true },
    }),
  savePreset: (data: {
    name: string
    chart_type: ChartStyleTypeApi
    style: object
  }): Promise<ChartStylePreset> => request.post('/chart/style/presets', data),
  removePreset: (id: number): Promise<{ success: true }> =>
    request.delete(`/chart/style/presets/${id}`),
}

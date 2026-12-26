import { ref } from 'vue'
import { dashboardApi } from '@/api/dashboard'
import {
  mergeViewResults,
  type DashboardEnumOption,
  type DashboardFilter,
  type ParamValues,
} from '@/utils/dashboard-filters'

/**
 * The filter bar state of a dashboard preview: the definitions the resource
 * was loaded with, the values its charts show, and the two calls a FilterBar
 * needs — a commit re-queries the views with the values (the server's
 * resolved values, presets included, become the bar's model) and dynamic
 * enum options are fetched per filter. Shared by every page that renders a
 * dashboard without the editor: the sidebar preview (SQPreviewShow), the
 * fullscreen `/#/dashboard-preview` page (SQPreviewSingle) — which had no bar
 * at all (DASHF-PREVIEW) — and anything later.
 *
 * The host loads the resource and calls `set()` with what `load_resource_prepare`
 * returned; `viewInfo` is read on every commit so a reload that replaced the
 * object is still merged into.
 */
export function useDashboardFilters(opts: {
  dashboardId: () => number | undefined
  viewInfo: () => Record<string, unknown>
}) {
  const filters = ref<DashboardFilter[]>([])
  const values = ref<ParamValues>({})
  const loading = ref(false)

  const set = (defs: DashboardFilter[] | undefined, resolved: ParamValues | undefined) => {
    filters.value = defs ?? []
    values.value = { ...(resolved ?? {}) }
  }

  const apply = async (next: ParamValues) => {
    values.value = next
    const id = opts.dashboardId()
    if (!id) return
    loading.value = true
    try {
      const res = await dashboardApi.query_views({ id, params: next })
      mergeViewResults(opts.viewInfo(), res.views)
      values.value = res.params
    } catch {
      // the request client already showed the server's message
    } finally {
      loading.value = false
    }
  }

  const loadOptions = async (f: DashboardFilter): Promise<DashboardEnumOption[]> =>
    opts.dashboardId() ? dashboardApi.filter_options({ id: opts.dashboardId()!, name: f.name }) : []

  return { filters, values, loading, set, apply, loadOptions }
}

import { request } from '@/utils/request'
import type { DashboardFilter, ParamValues } from '@/utils/dashboard-filters'

/** One refreshed view of query_views (what the page merges into its view info). */
export interface ViewQueryResult {
  status: 'success' | 'failed'
  message: string
  data: { data: Record<string, unknown>[] }
}

export interface QueryViewsResult {
  views: Record<string, ViewQueryResult>
  /** The values the server resolved (defaults applied) — the filter bar shows them. */
  params: ParamValues
}

/** test_sql: the frontend data shape + the final SQL the server executed. */
export interface TestSqlResult {
  fields: string[]
  fields_info: unknown
  data: Record<string, unknown>[]
  truncated?: boolean
  sql?: string
}

export const dashboardApi = {
  list_resource: (params: any) => request.post('/dashboard/list_resource', params),
  load_resource: (params: any) => request.post('/dashboard/load_resource', params),
  create_resource: (params: any) => request.post('/dashboard/create_resource', params),
  update_resource: (params: any) => request.post('/dashboard/update_resource', params),
  create_canvas: (params: any) => request.post('/dashboard/create_canvas', params),
  update_canvas: (params: any) => request.post('/dashboard/update_canvas', params),
  check_name: (params: any) => request.post('/dashboard/check_name', params),
  delete_resource: (params: any) =>
    request.delete(`/dashboard/delete_resource/${params.id}/${params.name}`, params),
  // The move target travels in the BODY (the backend reads body.pid); the
  // params object used to be spread into the axios config instead, so every
  // move reached the server without a pid and landed in the root folder.
  move_resource: (params: any) =>
    request.delete(`/dashboard/move_resource/${params.id}`, { data: { pid: params.pid } }),
  // SQL views + filters: the stored SQL of (a subset of) the views re-run with
  // the filter values; nothing is persisted
  query_views: (params: {
    id: number
    params?: ParamValues
    component_ids?: string[]
  }): Promise<QueryViewsResult> => request.post('/dashboard/query_views', params),
  // the SQL editor's Run — client-written SQL, validated server-side. The
  // editor shows the server's message inline, so no global toast (customError).
  test_sql: (params: {
    datasource: number
    sql: string
    filters?: DashboardFilter[]
    params?: ParamValues
    limit?: number
  }): Promise<TestSqlResult> =>
    request.post('/dashboard/test_sql', params, { requestOptions: { customError: true } }),
  // the options of one enum filter (static list or its option SQL, run server-side)
  filter_options: (params: {
    id: number
    name: string
  }): Promise<{ label: string; value: string }[]> =>
    request.post('/dashboard/filter_options', params),
}

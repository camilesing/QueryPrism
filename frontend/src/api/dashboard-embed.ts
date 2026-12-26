import { request } from '@/utils/request'
import { getLocale } from '@/utils/utils'

export type EmbedLinkState = 'active' | 'disabled' | 'expired'

/** A dashboard embed link as the management dialog reads it (the bcrypt hash
 *  never leaves the server — only `has_password`). */
export interface DashboardEmbedItem {
  id: number
  dashboard_id: number
  name: string
  token: string
  has_password: boolean
  domain: string[]
  expires_at: number | null
  status: string
  state: EmbedLinkState
  create_time: number
}

export type DashboardEmbedWrite = {
  dashboard_id?: number
  id?: number
  name?: string
  password?: string
  clear_password?: boolean
  domain?: string
  /** ISO datetime, or null for "never". */
  expires_at?: string | null
  status?: 'active' | 'disabled'
}

// Management: workspace admins only (JwtAuthGuard + WsAdminGuard).
export const dashboardEmbedApi = {
  list: (dashboardId: number): Promise<DashboardEmbedItem[]> =>
    request.post('/dashboard/embed/list', { dashboard_id: dashboardId }),
  create: (data: DashboardEmbedWrite): Promise<DashboardEmbedItem> =>
    request.post('/dashboard/embed', data),
  update: (data: DashboardEmbedWrite): Promise<DashboardEmbedItem> =>
    request.put('/dashboard/embed', data),
  remove: (id: number): Promise<{ success: true }> => request.delete(`/dashboard/embed/${id}`),
}

/** What the embed page learns about a link before it authenticates. */
export interface EmbedInfo {
  state: 'active'
  name: string
  has_password: boolean
}

export interface EmbedSession {
  access_token: string
  expires_at: number
}

/** The dashboard of a link — the same wire fields the dashboard preview
 *  renders (canvas fields as JSON strings), nothing else. */
export interface EmbedContent {
  id: number
  name: string
  canvas_style_data: string
  component_data: string
  canvas_view_info: string
  /** JSON string of the filter definitions (never their option SQL). */
  filters: string
  /** The filter values the server resolved for this read. */
  resolved_params: Record<string, unknown>
  expires_at: number | null
  /** Parent-page origins allowed to embed the link; empty = any origin. */
  allowed_origins: string[]
}

/** One refreshed view of the embed query (a failed one reports a generic message). */
export interface EmbedViewResult {
  status: 'success' | 'failed'
  message: string
  data: { data: Record<string, unknown>[] }
}

export interface EmbedQueryResult {
  views: Record<string, EmbedViewResult>
  params: Record<string, unknown>
}

/** An error of the public embed surface: the HTTP status plus the server's
 *  plain-text message. */
export class EmbedRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/**
 * The embed page's own client — plain fetch on purpose: the page is public, so
 * it must never attach the admin JWT from request.ts's interceptor, nor hit
 * its 401 → login redirect. Responses are unwrapped from the standard envelope;
 * a non-2xx status rejects with EmbedRequestError (body = the server message).
 */
const base = import.meta.env.VITE_API_BASE_URL

async function call<T>(
  url: string,
  init: { method?: string; body?: string; accessToken?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const locale = getLocale()
  if (locale) headers['Accept-Language'] = locale
  if (init.accessToken) headers['X-QUERYPRISM-EMBED-TOKEN'] = init.accessToken
  let res: Response
  try {
    res = await fetch(base + url, { method: init.method ?? 'GET', headers, body: init.body })
  } catch {
    throw new EmbedRequestError(0, 'Network error')
  }
  const text = await res.text()
  if (!res.ok) throw new EmbedRequestError(res.status, text)
  try {
    const body = JSON.parse(text)
    return (body && body.code === 0 ? body.data : body) as T
  } catch {
    return text as unknown as T
  }
}

export const embedPublicApi = {
  info: (token: string) => call<EmbedInfo>(`/embed/dashboard/${token}`),
  session: (token: string, password?: string) =>
    call<EmbedSession>(`/embed/dashboard/${token}/session`, {
      method: 'POST',
      body: JSON.stringify(password ? { password } : {}),
    }),
  content: (token: string, accessToken: string) =>
    call<EmbedContent>(`/embed/dashboard/${token}/content`, { accessToken }),
  // the filter refresh + dynamic enum options — same session header, same
  // per-link rate limit as content (each re-runs stored SQL)
  query: (
    token: string,
    accessToken: string,
    body: { params?: Record<string, unknown>; component_ids?: string[] }
  ) =>
    call<EmbedQueryResult>(`/embed/dashboard/${token}/query`, {
      method: 'POST',
      body: JSON.stringify(body),
      accessToken,
    }),
  filterOptions: (token: string, accessToken: string, name: string) =>
    call<{ label: string; value: string }[]>(`/embed/dashboard/${token}/filter_options`, {
      method: 'POST',
      body: JSON.stringify({ name }),
      accessToken,
    }),
}

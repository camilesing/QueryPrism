import { request } from '@/utils/request'

/** Workspace readiness report (semantic-layer plan M6). */
export interface ReadinessCheck {
  key: 'datasource' | 'tables' | 'llm' | 'relations' | 'semantic' | 'vector' | 'budget'
  status: 'ok' | 'warn' | 'fail'
  detail: string
}
export interface ReadinessReport {
  ready: boolean
  checks: ReadinessCheck[]
}
export const readinessApi = {
  /** Any member; scoped to the caller's workspace. */
  check: () => request.post<ReadinessReport>('/system/readiness'),
}

export const modelApi = {
  queryAll: (keyword?: string) =>
    request.get('/system/aimodel', { params: keyword ? { keyword } : {} }),
  // API keys/domains travel plaintext: the backend AES-256-GCM-encrypts them
  // at rest (the old LicenseGenerator.queryprismEncrypt was an identity shim).
  add: (data: any) => request.post('/system/aimodel', data),
  edit: (data: any) => request.put('/system/aimodel', data),
  delete: (id: number) => request.delete(`/system/aimodel/${id}`),
  query: (id: number) => request.get(`/system/aimodel/${id}`),
  setDefault: (id: number) => request.put(`/system/aimodel/default/${id}`),
  check: (data: any, controller?: AbortController) =>
    request.fetchStream('/system/aimodel/status', data, controller),
  list_by_ws: () => request.get(`/system/aimodel/list/by_ws`),
}

import { request } from '@/utils/request'

/** MetaDataImprove M2 — table/field semantics admin API (snake_case wire). */
export type SemanticEntityType = 'table' | 'field'
export type SemanticScope = 'GLOBAL' | 'WORKSPACE' | 'PERSONAL'

export interface SemanticRow {
  id: number
  scope: SemanticScope
  oid: number | null
  owner_uid: number | null
  datasource_id: number
  table_name: string
  field_name?: string
  role?: string
  meaning: string
  aliases: string[] | null
  unit?: string | null
  enum_values?: Array<{ value: string; label?: string }> | null
  enabled: boolean
  version: number
  create_by: number | null
  create_time: string
  update_time: string
  table_exists: boolean
}

export interface SemanticPage<T> {
  current_page: number
  page_size: number
  total_count: number
  total_pages: number
  data: T[]
}

export interface SemanticChangeRequestRow {
  id: number
  entity_type: SemanticEntityType
  action: 'upsert' | 'remove'
  target_type: SemanticScope
  payload: {
    datasource_id?: number
    table_name?: string
    field_name?: string
    meaning?: string
    aliases?: string[]
    [key: string]: unknown
  }
  status: 'pending' | 'approved' | 'rejected'
  proposer_uid: number
  proposer: string | null
  reviewer_uid: number | null
  review_note: string | null
  reviewed_at: string | null
  create_time: string
}

export interface SemanticVersionRow {
  id: number
  version: number
  snapshot: {
    meaning?: string
    aliases?: string[] | null
    enabled?: boolean
    source?: string
  } & Record<string, unknown>
  changed_by: number | null
  note: string | null
  create_time: string
}

export const semanticApi = {
  page: (
    entityType: SemanticEntityType,
    currentPage: number,
    pageSize: number,
    params?: { scope?: string; datasource_id?: number; keyword?: string }
  ) =>
    request.get<SemanticPage<SemanticRow>>(
      `/system/semantic/page/${entityType}/${currentPage}/${pageSize}`,
      { params }
    ),
  requests: (box: 'pending' | 'mine', currentPage: number, pageSize: number) =>
    request.get<SemanticPage<SemanticChangeRequestRow>>(
      `/system/semantic/requests/${box}/${currentPage}/${pageSize}`
    ),
  versions: (entityType: SemanticEntityType, id: number) =>
    request.get<SemanticVersionRow[]>(`/system/semantic/versions/${entityType}/${id}`),
  /** Returns {applied:true,id} or {applied:false,request_id} (proposal). */
  upsert: (data: Record<string, unknown>) =>
    request.put<{ applied: boolean; id?: number; request_id?: number }>('/system/semantic', data),
  review: (data: { id: number; approve: boolean; review_note?: string }) =>
    request.put('/system/semantic/request/review', data),
  remove: (entityType: SemanticEntityType, ids: number[]) =>
    request.delete('/system/semantic', {
      params: { entity_type: entityType },
      data: ids,
    }),
  setEnabled: (entityType: SemanticEntityType, id: number, enabled: boolean) =>
    request.get(`/system/semantic/${entityType}/${id}/enable/${enabled}`),
  /** Dimension-enum collection (M3.3): bounded DISTINCT sampling over the
   *  datasource's dimension fields; backfills enumValues on rows the actor
   *  may edit directly. Rate-limited per datasource. */
  collectEnum: (datasourceId: number) =>
    request.post<EnumCollectSummary>(`/system/semantic/collect_enum/${datasourceId}`),
  /** On-demand field-role / enum / metric suggestions for one table
   *  (workspace admins); accept goes through the normal governance path. */
  propose: (datasourceId: number, tableName: string) =>
    request.post<ProposalResult>('/system/semantic/propose', {
      datasource_id: datasourceId,
      table_name: tableName,
    }),
  acceptProposals: (items: ProposalAcceptItem[]) =>
    request.post<ProposalAcceptResult>('/system/semantic/propose/accept', { items }),
  /** Apache Ossie semantic-model YAML import (semantic-layer plan M5) — the
   *  same additive summary as the Excel import. */
  importOssie: (datasourceId: number, yaml: string) =>
    request.post<ImportOutcome>('/system/semantic/import_ossie', {
      datasource_id: datasourceId,
      yaml,
    }),
}

/** Additive import summary shared by the Excel and Ossie imports. */
export interface ImportOutcome {
  applied: number
  by_scope?: Record<string, number>
  failed: Array<{ row: string; reason: string }>
}

/** One field-role / enum / metric suggestion (snake wire). `empty` is a
 *  whole-table all-NULL finding (plan M3): shown as a hint, never accepted. */
export interface ProposalSuggestion {
  kind: 'role' | 'enum' | 'metric' | 'empty'
  field: string
  role?: string
  confidence: number
  reason: string
  enum_values?: string[]
  metric?: { name: string; aggregation: string }
  /** Synced column comment — the meaning the accept path falls back to; the
   *  panel pre-fills it. null when the column has no comment. */
  comment?: string | null
}

export interface ProposalResult {
  datasource_id: number
  table_name: string
  sampled_rows: number
  suggestions: ProposalSuggestion[]
}

export interface ProposalAcceptItem {
  datasource_id: number
  table_name: string
  field_name: string
  kind: 'role' | 'enum' | 'metric'
  role?: string
  enum_values?: string[]
  meaning?: string
  scope?: 'WORKSPACE' | 'GLOBAL' | 'PERSONAL'
  metric_name?: string
  aggregation?: string
}

interface ProposalAcceptBase {
  field_name: string
  kind: string
}

export interface ProposalAcceptResult {
  accepted: Array<ProposalAcceptBase & { applied: boolean; id?: number; request_id?: number }>
  failed: Array<ProposalAcceptBase & { error: string }>
}

/** Per-field outcome of one collectEnum run (snake wire). */
export interface EnumCollectSummary {
  collected: Array<{
    id: number
    table_name: string
    field_name: string
    values: number
  }>
  skipped: Array<{
    id: number
    table_name: string
    field_name: string
    reason: string
  }>
}

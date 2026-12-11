import { request } from '@/utils/request'

export type SkillLicense = 'mit' | 'apache-2.0' | 'noncommercial' | 'proprietary' | 'unknown'

export type SkillResourceKind = 'tokens' | 'reference' | 'template' | 'script' | 'asset' | 'other'

export interface SkillResource {
  path: string
  kind: SkillResourceKind
  bytes: number
}

/** One Agent Skill as the admin page lists it (GET /system/skills). */
export interface SkillListItem {
  name: string
  description: string
  enabled: boolean
  license: SkillLicense
  dir: string
  root: string
  file_count: number
  bytes: number
  /** Whether the skill carries any style material for the theme prompt. */
  has_style_guide: boolean
  resource_counts: Record<SkillResourceKind, number>
}

export interface SkillListPayload {
  skills: SkillListItem[]
  roots: string[]
  missing_roots: string[]
  guide_chars: number
}

export interface SkillDetail {
  skill: SkillListItem
  resources: SkillResource[]
  brief: string
}

export const skillApi = {
  list: (): Promise<SkillListPayload> =>
    request.get('/system/skills', { requestOptions: { silent: true } }),
  rescan: (): Promise<SkillListPayload> => request.post('/system/skills/rescan'),
  toggle: (name: string, enabled: boolean): Promise<{ skill: SkillListItem; enabled: string[] }> =>
    request.put(`/system/skills/${encodeURIComponent(name)}`, { enabled }),
  detail: (name: string): Promise<SkillDetail> =>
    request.get(`/system/skills/${encodeURIComponent(name)}`, {
      requestOptions: { silent: true },
    }),
}

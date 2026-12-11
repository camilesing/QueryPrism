<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus-secondary'
import { skillApi, type SkillDetail, type SkillListItem, type SkillListPayload } from '@/api/skill'

/**
 * Agent Skills — the admin surface of the SKILL.md loader (backend skill/).
 * Lists every skill found under SKILL_ROOTS, shows its license (a
 * noncommercial skill needs a commercial license for product integration),
 * whether it carries a design guide, and lets uid 1 enable it as a design
 * reference for the AI theme prompt. The expanded row shows exactly the brief
 * the theme prompt would receive.
 */
const { t } = useI18n()

const loading = ref(false)
const payload = ref<SkillListPayload | null>(null)
const details = ref<Record<string, SkillDetail>>({})

const skills = computed(() => payload.value?.skills ?? [])
const enabledCount = computed(() => skills.value.filter((s) => s.enabled).length)

const load = async () => {
  loading.value = true
  try {
    payload.value = await skillApi.list()
  } finally {
    loading.value = false
  }
}
onMounted(load)

const rescan = async () => {
  loading.value = true
  try {
    payload.value = await skillApi.rescan()
    details.value = {}
    ElMessage.success(t('skill.rescan_done', { count: payload.value.skills.length }))
  } finally {
    loading.value = false
  }
}

const toggle = async (row: SkillListItem, enabled: boolean) => {
  try {
    const res = await skillApi.toggle(row.name, enabled)
    row.enabled = res.skill.enabled
  } catch {
    row.enabled = !enabled
    ElMessage.error(t('skill.toggle_failed'))
  }
}

/** The expanded row lazily loads the skill's resources + brief. */
const onExpand = async (row: SkillListItem, expandedRows: SkillListItem[]) => {
  if (!expandedRows.includes(row) || details.value[row.name]) return
  details.value[row.name] = await skillApi.detail(row.name)
}

const licenseLabel = (row: SkillListItem) =>
  t(`skill.license_${row.license === 'apache-2.0' ? 'apache' : row.license}`)
const licenseType = (row: SkillListItem): 'success' | 'warning' | 'info' =>
  row.license === 'noncommercial' || row.license === 'proprietary'
    ? 'warning'
    : row.license === 'unknown'
      ? 'info'
      : 'success'

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024
    ? (bytes / (1024 * 1024)).toFixed(1) + ' MB'
    : Math.max(1, Math.round(bytes / 1024)) + ' KB'

const resourcesLabel = (row: SkillListItem) => {
  const c = row.resource_counts
  return t('skill.resources', {
    tokens: c.tokens ?? 0,
    reference: c.reference ?? 0,
    template: c.template ?? 0,
    script: c.script ?? 0,
  })
}
</script>

<template>
  <div class="skill-page">
    <div class="skill-header">
      <div class="skill-title">{{ t('skill.title') }}</div>
      <div class="skill-intro">{{ t('skill.intro') }}</div>
      <div v-if="payload" class="skill-roots">
        <span class="skill-roots-label">{{ t('skill.roots') }}:</span>
        <template v-if="payload.roots.length">
          <code v-for="r in payload.roots" :key="r" class="skill-root">{{ r }}</code>
        </template>
        <span v-else class="skill-missing">{{ t('skill.no_roots') }}</span>
        <template v-if="payload.missing_roots.length">
          <span class="skill-roots-label">{{ t('skill.missing_roots') }}:</span>
          <code v-for="r in payload.missing_roots" :key="r" class="skill-root skill-missing">{{
            r
          }}</code>
        </template>
        <span class="skill-budget">{{
          t('skill.guide_chars', { count: payload.guide_chars })
        }}</span>
      </div>
      <div class="skill-actions">
        <span class="skill-count">{{ enabledCount }} / {{ skills.length }}</span>
        <el-button :loading="loading" @click="rescan">{{ t('skill.rescan') }}</el-button>
      </div>
    </div>

    <el-table
      v-loading="loading"
      :data="skills"
      row-key="name"
      :empty-text="t('skill.empty')"
      @expand-change="onExpand"
    >
      <el-table-column type="expand">
        <template #default="{ row }">
          <div class="skill-detail">
            <div class="skill-detail-meta">
              <span
                >{{ t('skill.dir') }}: <code>{{ row.dir }}</code></span
              >
              <span>{{
                t('skill.files', { count: row.file_count, size: formatSize(row.bytes) })
              }}</span>
            </div>
            <div v-if="details[row.name]" class="skill-detail-resources">
              <code
                v-for="r in details[row.name].resources.slice(0, 40)"
                :key="r.path"
                class="skill-resource"
              >
                {{ r.path }}
              </code>
              <span v-if="details[row.name].resources.length > 40" class="skill-more">
                +{{ details[row.name].resources.length - 40 }}
              </span>
            </div>
            <div class="skill-detail-brief-title">{{ t('skill.brief') }}</div>
            <pre v-if="details[row.name]?.brief" class="skill-brief">{{
              details[row.name].brief
            }}</pre>
            <div v-else class="skill-nobrief">{{ t('skill.guide_no') }}</div>
          </div>
        </template>
      </el-table-column>
      <el-table-column :label="t('skill.col_name')" min-width="260">
        <template #default="{ row }">
          <div class="skill-name">{{ row.name }}</div>
          <div class="skill-desc" :title="row.description">{{ row.description || '-' }}</div>
        </template>
      </el-table-column>
      <el-table-column :label="t('skill.col_license')" width="140">
        <template #default="{ row }">
          <el-tooltip
            v-if="row.license === 'noncommercial'"
            effect="dark"
            :content="t('skill.license_noncommercial_hint')"
            placement="top"
          >
            <el-tag :type="licenseType(row)" size="small">{{ licenseLabel(row) }}</el-tag>
          </el-tooltip>
          <el-tag v-else :type="licenseType(row)" size="small">{{ licenseLabel(row) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('skill.col_resources')" min-width="220">
        <template #default="{ row }">{{ resourcesLabel(row) }}</template>
      </el-table-column>
      <el-table-column :label="t('skill.col_guide')" width="120">
        <template #default="{ row }">
          <span v-if="row.has_style_guide" class="skill-guide-yes">{{
            t('skill.guide_yes', { count: '' }).replace(' ', '')
          }}</span>
          <span v-else class="skill-guide-no">{{ t('skill.guide_no') }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="t('skill.col_enabled')" width="110" align="center">
        <template #default="{ row }">
          <el-switch
            :model-value="row.enabled"
            :disabled="!row.has_style_guide"
            @change="(v: string | number | boolean) => toggle(row, !!v)"
          />
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>

<style lang="less" scoped>
.skill-page {
  padding: 16px;
  background: #fff;
  border-radius: 8px;
  min-height: calc(100vh - 120px);

  .skill-header {
    position: relative;
    margin-bottom: 16px;
    .skill-title {
      font-size: 16px;
      font-weight: 500;
      line-height: 24px;
    }
    .skill-intro {
      margin-top: 6px;
      max-width: 860px;
      font-size: 12px;
      line-height: 20px;
      color: #8f959e;
    }
    .skill-roots {
      margin-top: 10px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      line-height: 20px;
      color: #1f2329;
      .skill-roots-label {
        color: #8f959e;
      }
      .skill-root {
        font-size: 12px;
        padding: 1px 6px;
        border-radius: 4px;
        background: rgba(31, 35, 41, 0.06);
      }
      .skill-missing {
        color: var(--ed-color-danger);
      }
      .skill-budget {
        color: #8f959e;
      }
    }
    .skill-actions {
      position: absolute;
      right: 0;
      top: 0;
      display: flex;
      align-items: center;
      gap: 12px;
      .skill-count {
        font-size: 12px;
        color: #8f959e;
      }
    }
  }

  .skill-name {
    font-weight: 500;
    line-height: 20px;
  }
  .skill-desc {
    margin-top: 2px;
    font-size: 12px;
    line-height: 18px;
    color: #8f959e;
    max-width: 480px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .skill-guide-yes {
    color: var(--ed-color-primary);
  }
  .skill-guide-no {
    color: #8f959e;
  }

  .skill-detail {
    padding: 8px 16px 12px 48px;
    font-size: 12px;
    line-height: 20px;
    .skill-detail-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      color: #8f959e;
      code {
        color: #1f2329;
      }
    }
    .skill-detail-resources {
      margin: 8px 0;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      .skill-resource {
        font-size: 11px;
        padding: 0 6px;
        border-radius: 4px;
        background: rgba(31, 35, 41, 0.06);
      }
      .skill-more {
        color: #8f959e;
      }
    }
    .skill-detail-brief-title {
      margin-top: 8px;
      color: #8f959e;
    }
    .skill-brief {
      margin: 6px 0 0;
      padding: 12px;
      max-height: 360px;
      overflow: auto;
      border-radius: 6px;
      background: #f5f6f7;
      font-size: 11px;
      line-height: 18px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .skill-nobrief {
      color: #8f959e;
    }
  }
}
</style>

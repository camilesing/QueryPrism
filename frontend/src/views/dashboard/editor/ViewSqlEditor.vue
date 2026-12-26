<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { dashboardApi, type TestSqlResult } from '@/api/dashboard'
import { datasourceApi } from '@/api/datasource'
import { dashboardStoreWithOut } from '@/stores/dashboard/dashboard'
import { useEmittLazy } from '@/utils/useEmitt'
import type { ChartTypes } from '@/views/chat/component/BaseChart'

/**
 * The SQL editor of ONE view (SQView) of the dashboard: pick a datasource, write
 * or paste the SQL, run it (POST /dashboard/test_sql — the server substitutes
 * the dashboard's `{{param}}` with the current filter values and validates the
 * statement read-only), map the result columns to the chart, and save the
 * SQL / datasource / chart back into the view's canvas_view_info — the same
 * fields a chart picked from a chat record carries, so the saved view refreshes
 * through the normal load path.
 *
 * Known limitations: a plain textarea (no completion / highlighting); the
 * mapping covers type / X / Y / series / title — anything fancier stays on the
 * existing style panel; the preview shows the first 100 rows of the result.
 */
const { t } = useI18n()
const dashboardStore = dashboardStoreWithOut()
const { canvasViewInfo, filters, filterValues } = storeToRefs(dashboardStore)

const PREVIEW_ROWS = 100
const visible = ref(false)
const componentId = ref<string | number>('')
const datasources = ref<{ id: number; name: string }[]>([])
const running = ref(false)
const error = ref('')
const result = ref<TestSqlResult | null>(null)
const sqlInputRef = ref<{ textarea?: HTMLTextAreaElement } | null>(null)

const form = reactive({
  datasource: undefined as number | undefined,
  sql: '',
  title: '',
  type: 'table' as ChartTypes,
  x: '',
  y: [] as string[],
  series: '',
})

const typeOptions = computed(() => [
  { value: 'table', label: t('chat.chart_type.table') },
  { value: 'column', label: t('chat.chart_type.column') },
  { value: 'bar', label: t('chat.chart_type.bar') },
  { value: 'line', label: t('chat.chart_type.line') },
  { value: 'pie', label: t('chat.chart_type.pie') },
])

const fields = computed(() => result.value?.fields ?? [])
const previewRows = computed(() => (result.value?.data ?? []).slice(0, PREVIEW_ROWS))

/** What the SQL may reference: the dashboard's filters, with the right
 *  placeholder per type (ranges expose two names; a multi-select is a list). */
const paramHints = computed(() => {
  const out: { insert: string; label: string }[] = []
  const side = (name: string, suffix: string, key: string) =>
    out.push({ insert: `{{${name}.${suffix}}}`, label: `${t(key)}` })
  for (const f of filters.value) {
    if (f.type === 'date_range') {
      side(f.name, 'start', 'dashboard.param_start')
      side(f.name, 'end', 'dashboard.param_end')
    } else if (f.type === 'number_range') {
      side(f.name, 'min', 'dashboard.param_min')
      side(f.name, 'max', 'dashboard.param_max')
    } else {
      out.push({
        insert: f.multiple ? `IN ({{${f.name}}})` : `{{${f.name}}}`,
        label: f.multiple ? `${f.label} (${t('dashboard.filter_multiple')})` : f.label,
      })
    }
  }
  return out
})

const loadDatasources = async () => {
  if (datasources.value.length) return
  try {
    const rows: Array<{ id: number; name: string }> = await datasourceApi.list()
    datasources.value = (rows ?? []).map((r) => ({ id: r.id, name: r.name }))
  } catch {
    datasources.value = []
  }
}

const open = (id: string | number) => {
  componentId.value = id
  const info = (canvasViewInfo.value as Record<string, any>)[id] ?? {}
  const chart = info.chart ?? {}
  form.datasource = info.datasource ?? undefined
  form.sql = info.sql ?? ''
  form.title = chart.title ?? ''
  form.type = (chart.type ?? chart.sourceType ?? 'table') as ChartTypes
  form.x = chart.xAxis?.[0]?.value ?? ''
  form.y = (chart.yAxis ?? []).map((a: { value: string }) => a.value)
  form.series = chart.series?.[0]?.value ?? ''
  const rows: Record<string, unknown>[] = info.data?.data ?? []
  result.value = rows.length
    ? { fields: Object.keys(rows[0]), fields_info: null, data: rows }
    : null
  error.value = ''
  visible.value = true
  loadDatasources()
}

const isNumeric = (v: unknown): boolean =>
  typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)))

/** Keep a mapping that still fits the result; default one for a fresh result:
 *  first column on X, the numeric ones on Y. */
const autoMap = () => {
  const fs = fields.value
  const rows = result.value?.data ?? []
  if (!fs.length) return
  if (!fs.includes(form.x)) form.x = fs[0]
  if (!form.y.some((c) => fs.includes(c))) {
    form.y = fs.filter((c) => c !== form.x && rows.length > 0 && isNumeric(rows[0][c]))
    if (!form.y.length) form.y = fs.filter((c) => c !== form.x).slice(0, 1)
  }
  if (!fs.includes(form.series)) form.series = ''
}

const messageOf = (e: unknown): string => {
  const err = e as { response?: { data?: unknown }; message?: string }
  const data = err?.response?.data
  if (typeof data === 'string' && data) return data
  if (
    data &&
    typeof data === 'object' &&
    typeof (data as { message?: unknown }).message === 'string'
  ) {
    return (data as { message: string }).message
  }
  return err?.message ?? String(e)
}

const run = async () => {
  if (!form.datasource) {
    ElMessage.warning(t('dashboard.sql_pick_datasource'))
    return
  }
  if (!form.sql.trim()) {
    ElMessage.warning(t('dashboard.sql_empty'))
    return
  }
  running.value = true
  error.value = ''
  try {
    result.value = await dashboardApi.test_sql({
      datasource: form.datasource,
      sql: form.sql,
      filters: filters.value,
      params: filterValues.value,
    })
    autoMap()
  } catch (e) {
    result.value = null
    error.value = messageOf(e)
  } finally {
    running.value = false
  }
}

/** Insert a placeholder at the caret of the SQL textarea. */
const insertParam = (hint: { insert: string }) => {
  const el = sqlInputRef.value?.textarea
  const text = form.sql
  if (!el) {
    form.sql = text + hint.insert
    return
  }
  const start = el.selectionStart ?? text.length
  const end = el.selectionEnd ?? text.length
  form.sql = text.slice(0, start) + hint.insert + text.slice(end)
  requestAnimationFrame(() => {
    el.focus()
    const pos = start + hint.insert.length
    el.setSelectionRange(pos, pos)
  })
}

const save = () => {
  const id = componentId.value
  const info = (canvasViewInfo.value as Record<string, any>)[id] ?? {}
  if (!form.datasource || !form.sql.trim()) {
    ElMessage.warning(t('dashboard.sql_empty'))
    return
  }
  const fs = fields.value
  const axis = (v: string) => (v && fs.includes(v) ? [{ name: v, value: v }] : [])
  const isTable = form.type === 'table'
  dashboardStore.addCanvasViewInfo({
    ...info,
    id,
    datasource: form.datasource,
    sql: form.sql,
    chart: {
      ...(info.chart ?? {}),
      type: form.type,
      sourceType: form.type,
      title: form.title.trim() || t('dashboard.new_view'),
      columns: fs.map((f) => ({ name: f, value: f })),
      xAxis: isTable ? [] : axis(form.x),
      yAxis: isTable
        ? []
        : form.y.filter((c) => fs.includes(c)).map((c) => ({ name: c, value: c })),
      series: isTable ? [] : axis(form.series),
    },
    // the preview the author just ran is what the view shows until the next
    // load / filter refresh re-executes the SQL
    data: result.value ? { data: result.value.data } : (info.data ?? { data: [] }),
    status: 'success',
    message: '',
  })
  useEmittLazy(`view-render-${id}`)
  visible.value = false
}

defineExpose({ open })
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('dashboard.sql_editor')"
    width="960px"
    append-to-body
    :close-on-click-modal="false"
    class="sql-editor-dialog"
  >
    <div class="editor-layout">
      <div class="editor-left">
        <div class="form-row">
          <span class="form-label">{{ t('dashboard.sql_datasource') }}</span>
          <el-select
            v-model="form.datasource"
            :placeholder="t('dashboard.sql_pick_datasource')"
            filterable
            class="form-control"
          >
            <el-option v-for="d in datasources" :key="d.id" :label="d.name" :value="d.id" />
          </el-select>
          <span class="form-label">{{ t('dashboard.title') }}</span>
          <el-input v-model="form.title" maxlength="64" class="form-control" />
        </div>

        <div class="sql-head">
          <span>SQL</span>
          <div v-if="paramHints.length" class="param-hints">
            <span class="param-hints-label">{{ t('dashboard.sql_params_available') }}</span>
            <el-tag
              v-for="h in paramHints"
              :key="h.insert"
              size="small"
              effect="plain"
              class="param-tag"
              :title="h.insert"
              @click="insertParam(h)"
            >
              {{ h.label }}
            </el-tag>
          </div>
        </div>
        <el-input
          ref="sqlInputRef"
          v-model="form.sql"
          type="textarea"
          :rows="12"
          class="sql-input"
          :placeholder="t('dashboard.sql_placeholder')"
          @keydown.ctrl.enter.prevent="run"
          @keydown.meta.enter.prevent="run"
        />
        <div v-if="error" class="sql-error">{{ error }}</div>
        <div class="sql-actions">
          <el-button type="primary" size="small" :loading="running" @click="run">
            {{ t('dashboard.sql_run') }}
          </el-button>
          <span v-if="result && !error" class="sql-result-meta">
            {{
              t('dashboard.sql_rows', [
                (result.data ?? []).length,
                result.truncated ? t('dashboard.sql_truncated') : '',
              ])
            }}
          </span>
        </div>

        <div class="mapping">
          <span class="form-label">{{ t('dashboard.chart_type') }}</span>
          <el-select v-model="form.type" class="form-control form-control-sm">
            <el-option v-for="o in typeOptions" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
          <template v-if="form.type !== 'table'">
            <span class="form-label">{{ t('dashboard.axis_x') }}</span>
            <el-select v-model="form.x" class="form-control form-control-sm" clearable>
              <el-option v-for="f in fields" :key="f" :label="f" :value="f" />
            </el-select>
            <span class="form-label">{{ t('dashboard.axis_y') }}</span>
            <el-select v-model="form.y" multiple collapse-tags class="form-control">
              <el-option v-for="f in fields" :key="f" :label="f" :value="f" />
            </el-select>
            <span class="form-label">{{ t('dashboard.series') }}</span>
            <el-select v-model="form.series" class="form-control form-control-sm" clearable>
              <el-option v-for="f in fields" :key="f" :label="f" :value="f" />
            </el-select>
          </template>
        </div>
      </div>

      <div class="editor-right">
        <div class="result-title">{{ t('dashboard.sql_result_preview') }}</div>
        <el-table :data="previewRows" size="small" max-height="480" border>
          <el-table-column
            v-for="f in fields"
            :key="f"
            :prop="f"
            :label="f"
            min-width="120"
            show-overflow-tooltip
          />
        </el-table>
        <div v-if="!fields.length" class="result-empty">{{ t('dashboard.sql_result_empty') }}</div>
      </div>
    </div>

    <template #footer>
      <el-button @click="visible = false">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" @click="save">{{ t('common.save') }}</el-button>
    </template>
  </el-dialog>
</template>

<style lang="less" scoped>
.editor-layout {
  display: flex;
  gap: 16px;
}

.editor-left {
  flex: 1 1 55%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.editor-right {
  flex: 1 1 45%;
  min-width: 0;
  border-left: 1px solid rgba(31, 35, 41, 0.1);
  padding-left: 16px;
}

.form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.form-label {
  font-size: 13px;
  color: #646a73;
  white-space: nowrap;
}

.form-control {
  width: 180px;
}

.form-control-sm {
  width: 110px;
}

.sql-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  color: #646a73;
}

.param-hints {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.param-hints-label {
  margin-right: 4px;
}

.param-tag {
  cursor: pointer;
}

.sql-input :deep(textarea) {
  font-family: Menlo, Monaco, Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 18px;
}

.sql-error {
  font-size: 12px;
  line-height: 18px;
  color: var(--ed-color-danger);
  white-space: pre-wrap;
  word-break: break-all;
}

.sql-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.sql-result-meta {
  font-size: 12px;
  color: #8f959e;
}

.mapping {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid rgba(31, 35, 41, 0.1);
}

.result-title {
  font-size: 13px;
  font-weight: 500;
  color: #1f2329;
  margin-bottom: 8px;
}

.result-empty {
  text-align: center;
  color: #8f959e;
  font-size: 13px;
  padding: 24px 0;
}
</style>

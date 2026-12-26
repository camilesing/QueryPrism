<template>
  <el-card
    v-loading="loading"
    class="suggestion-panel"
    :class="{ 'has-suggestions': suggestions.length > 0 }"
  >
    <template #header>
      <div class="panel-head">
        <span>{{ t('semantic.suggest.title') }}</span>
        <div class="panel-actions">
          <el-select
            v-model="selectedDs"
            :placeholder="t('semantic.suggest.datasource')"
            filterable
            style="width: 200px"
          >
            <el-option v-for="ds in datasources" :key="ds.id" :label="ds.name" :value="ds.id" />
          </el-select>
          <el-select
            v-model="tableName"
            :placeholder="t('semantic.suggest.table')"
            filterable
            style="width: 220px"
            :disabled="!selectedDs"
          >
            <el-option
              v-for="table in tables"
              :key="table.table_name"
              :label="table.table_name"
              :value="table.table_name"
            />
          </el-select>
          <el-button type="primary" :disabled="!selectedDs || !tableName" @click="generate">
            {{ t('semantic.suggest.generate') }}
          </el-button>
        </div>
      </div>
    </template>

    <el-alert
      v-if="suggestions.length === 0"
      :title="t('semantic.suggest.empty')"
      type="info"
      :closable="false"
    />
    <template v-else>
      <div class="panel-meta">
        {{ t('semantic.suggest.generated', { n: suggestions.length, rows: sampledRows }) }}
        <span class="panel-hint">{{ t('semantic.suggest.hint') }}</span>
      </div>
      <!-- Fills the page like the entity tabs: the table scrolls inside and the
           footer stays visible. The card is overflow:hidden, so a long table
           used to push the accept button out of reach with no scrollbar. -->
      <div class="table-region">
        <el-table
          :data="suggestions"
          row-key="key"
          height="100%"
          @selection-change="onSelectionChange"
        >
          <el-table-column type="selection" width="44" :selectable="isAcceptable" />
          <el-table-column prop="field" :label="t('semantic.suggest.field')" min-width="130" />
          <el-table-column :label="t('semantic.suggest.kind')" width="96">
            <template #default="{ row }">
              <el-tag size="small" :type="kindTag(row.kind)">{{
                t(`semantic.suggest.kinds.${row.kind}`)
              }}</el-tag>
            </template>
          </el-table-column>
          <!-- Field role and aggregation are editable before accepting; enum
             values stay read-only (a curated change, made in the semantic list
             after acceptance). -->
          <el-table-column :label="t('semantic.suggest.value')" min-width="150">
            <template #default="{ row }">
              <el-select
                v-if="row.kind === 'role'"
                v-model="row.role"
                size="small"
                class="value-select"
              >
                <el-option
                  v-for="role in FIELD_ROLES"
                  :key="role"
                  :label="t(`semantic.role_${role}`)"
                  :value="role"
                />
              </el-select>
              <el-select
                v-else-if="row.kind === 'metric' && row.metric"
                v-model="row.metric.aggregation"
                size="small"
                class="value-select"
              >
                <el-option
                  v-for="aggregation in AGGREGATIONS"
                  :key="aggregation"
                  :label="aggregation"
                  :value="aggregation"
                />
              </el-select>
              <span v-else-if="row.kind === 'enum'">{{ (row.enum_values ?? []).join(', ') }}</span>
              <span v-else class="empty-hint">{{ t('semantic.suggest.empty_hint') }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="t('semantic.suggest.meaning')" min-width="180">
            <template #default="{ row }">
              <!-- Only field-role / enum rows carry a meaning: the accept endpoint
                 ignores it for metrics, and `empty` rows cannot be accepted.
                 Pre-filled from the column comment; while it is blank the row's
                 checkbox stays disabled (isAcceptable) — the red mark and the
                 tooltip say why. -->
              <div
                v-if="needsMeaning(row)"
                class="meaning-cell"
                :title="row.meaning.trim() ? undefined : t('semantic.suggest.meaning_required')"
              >
                <span v-if="!row.meaning.trim()" class="meaning-required">*</span>
                <el-input
                  v-model="row.meaning"
                  size="small"
                  :class="{ 'is-blank': !row.meaning.trim() }"
                  :placeholder="t('semantic.suggest.meaning_ph')"
                />
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('semantic.suggest.reason')" min-width="260" prop="reason" />
          <el-table-column :label="t('semantic.suggest.confidence')" width="96">
            <template #default="{ row }">{{ Math.round(row.confidence * 100) }}%</template>
          </el-table-column>
        </el-table>
      </div>
      <div class="panel-footer">
        <el-button
          type="primary"
          :disabled="selected.length === 0"
          :loading="accepting"
          @click="acceptSelected"
        >
          {{ t('semantic.suggest.accept_selected', { n: selected.length }) }}
        </el-button>
        <el-button :disabled="selected.length === 0" @click="ignoreSelected">
          {{ t('semantic.suggest.ignore_selected', { n: selected.length }) }}
        </el-button>
      </div>
    </template>
  </el-card>
</template>

<script lang="ts" setup>
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus-secondary'
import { datasourceApi } from '@/api/datasource'
import { semanticApi, type ProposalAcceptItem, type ProposalSuggestion } from '@/api/semantic'

interface Row extends ProposalSuggestion {
  /** Stable key: kind + field (one field can carry several kinds). */
  key: string
  /** Editable; pre-filled with the column comment (the backend's own meaning
   *  fallback). A blank role / enum row cannot be ticked — see isAcceptable. */
  meaning: string
}

const props = defineProps<{ datasourceId?: number | null }>()
const emit = defineEmits<{ (e: 'accepted'): void }>()
const { t } = useI18n()

const datasources = ref<Array<{ id: number; name: string }>>([])
const selectedDs = ref<number | undefined>(props.datasourceId ?? undefined)
const tables = ref<Array<{ table_name: string }>>([])
const tableName = ref('')
const loading = ref(false)
const accepting = ref(false)
const suggestions = ref<Row[]>([])
const selected = ref<Row[]>([])
const sampledRows = ref(0)
/** The selection the current suggestions were generated for. */
const genDs = ref<number>()
const genTable = ref<string>()

async function loadTables() {
  tables.value = []
  tableName.value = ''
  suggestions.value = []
  if (!selectedDs.value) return
  // `tableList` returns the backend's snake_case shape (`toTableSnake`), not
  // the camelCase `tableName` of the live `getTables` connector metadata.
  const list = (await datasourceApi.tableList(selectedDs.value)) as Array<{
    table_name: string
  }>
  tables.value = (list ?? []).map((table) => ({ table_name: table.table_name }))
}

onMounted(async () => {
  const list = (await datasourceApi.list()) as Array<{ id: number; name: string }>
  datasources.value = (list ?? []).map((ds) => ({ id: ds.id, name: ds.name }))
})

watch(
  () => props.datasourceId,
  (value) => (selectedDs.value = value ?? undefined)
)
watch(selectedDs, loadTables, { immediate: true })
// Suggestions belong to the datasource/table they were generated for: a
// selection change invalidates them, otherwise Accept writes field semantics
// of table A against table B.
watch([selectedDs, tableName], () => {
  suggestions.value = []
  selected.value = []
  sampledRows.value = 0
})

/** Field roles a `role` row can be switched to — the vocabulary of the semantic
 * list (`FIELD_ROLES` on the backend) and of `semantic.role_*` labels. */
const FIELD_ROLES = ['metric', 'dimension', 'time', 'other'] as const
/** Aggregations the proposal engine proposes; the dropdown offers the same set
 * (COUNT / COUNT_DISTINCT are valid for the accept endpoint but never proposed). */
const AGGREGATIONS = ['SUM', 'AVG', 'MAX', 'MIN'] as const

function kindTag(kind: string): 'primary' | 'success' | 'warning' | 'info' {
  if (kind === 'role') return 'primary'
  if (kind === 'metric') return 'warning'
  if (kind === 'empty') return 'info'
  return 'success'
}

/** Only field-role / enum rows carry a meaning: the accept endpoint requires
 *  one for them (a FieldSemantic row cannot be saved blank) and ignores it
 *  for metrics. */
function needsMeaning(row: Row) {
  return row.kind === 'role' || row.kind === 'enum'
}

/** Checkbox gate. An `empty` row (whole-table all-NULL column, plan M3) is a
 *  finding, not a proposal: the accept DTO rejects the kind by design — the
 *  fix is unchecking the column in the datasource field list. A role / enum
 *  row whose meaning is still blank (nothing typed, no comment pre-filled)
 *  would fail per item on accept, so it stays untickable until the admin
 *  types one: bulk accept never dies on "meaning required" again. */
function isAcceptable(row: Row) {
  if (row.kind === 'empty') return false
  return !needsMeaning(row) || row.meaning.trim() !== ''
}
type AcceptableRow = Row & { kind: Exclude<Row['kind'], 'empty'> }

async function generate() {
  if (!selectedDs.value || !tableName.value) return
  loading.value = true
  try {
    const result = await semanticApi.propose(selectedDs.value, tableName.value)
    genDs.value = selectedDs.value
    genTable.value = tableName.value
    suggestions.value = result.suggestions.map((s) => ({
      ...s,
      key: `${s.kind}:${s.field}`,
      // The column comment is what accept() would fall back to: show it as
      // the (editable) meaning instead of hiding the fallback.
      meaning: s.comment ?? '',
    }))
    sampledRows.value = result.sampled_rows
  } finally {
    loading.value = false
  }
}

function onSelectionChange(rows: Row[]) {
  selected.value = rows
}

function toItem(row: AcceptableRow): ProposalAcceptItem {
  const base = {
    datasource_id: (genDs.value ?? selectedDs.value) as number,
    table_name: genTable.value ?? tableName.value,
    field_name: row.field,
    kind: row.kind,
  }
  if (row.kind === 'metric') {
    // `metric_name` is not sent on purpose: the backend derives the metric
    // code from field + aggregation (`metricCode`), so it follows the dropdown
    // instead of keeping the code proposed for the original aggregation.
    return {
      ...base,
      aggregation: row.metric?.aggregation,
    }
  }
  return {
    ...base,
    role: row.role ?? (row.kind === 'enum' ? 'dimension' : undefined),
    enum_values: row.kind === 'enum' ? row.enum_values : undefined,
    meaning: row.meaning.trim() || undefined,
  }
}

async function acceptSelected() {
  // Belt and braces for the `selectable` column: an `empty` row never reaches
  // the request body (the DTO would turn the whole batch into a 400), and a
  // role / enum row whose meaning was cleared after ticking is dropped too.
  const acceptable = selected.value.filter((row): row is AcceptableRow => isAcceptable(row))
  if (acceptable.length === 0) return
  accepting.value = true
  try {
    const result = await semanticApi.acceptProposals(acceptable.map(toItem))
    const done = new Set(result.accepted.map((a) => `${a.kind}:${a.field_name}`))
    suggestions.value = suggestions.value.filter((row) => !done.has(row.key))
    selected.value = []
    if (result.failed.length > 0) {
      ElMessage.warning(
        t('semantic.suggest.partial', {
          ok: result.accepted.length,
          failed: result.failed.length,
          first: result.failed[0].error,
        })
      )
    } else {
      ElMessage.success(t('semantic.suggest.done', { n: result.accepted.length }))
    }
    if (result.accepted.length > 0) emit('accepted')
  } finally {
    accepting.value = false
  }
}

function ignoreSelected() {
  const ignored = new Set(selected.value.map((row) => row.key))
  suggestions.value = suggestions.value.filter((row) => !ignored.has(row.key))
  selected.value = []
}
</script>

<style scoped lang="less">
.suggestion-panel {
  margin-top: 12px;
  // With suggestions the card fills the page like the entity tabs: the table
  // scrolls inside, the meta line and the footer stay visible. The card is
  // overflow:hidden, so a long table used to push the accept button out of
  // reach with no scrollbar to get there.
  &.has-suggestions {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;

    :deep(.ed-card__body) {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }
  }
}
.table-region {
  flex: 1;
  min-height: 0;
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.panel-actions {
  display: flex;
  gap: 8px;
}
.panel-meta {
  margin-bottom: 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.panel-hint {
  margin-left: 12px;
}
.value-select {
  width: 100%;
}
.meaning-cell {
  display: flex;
  align-items: center;
  gap: 4px;
}
.meaning-required {
  flex: none;
  color: var(--ed-color-danger);
  font-weight: 600;
}
// A blank required meaning: the input itself says so, not only the asterisk.
.meaning-cell .is-blank :deep(.ed-input__wrapper) {
  box-shadow: 0 0 0 1px var(--ed-color-danger) inset;
}
.panel-footer {
  margin-top: 12px;
}
.empty-hint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
</style>

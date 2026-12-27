<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  isDynamicEnum,
  isRangeFilter,
  type DashboardEnumOption,
  type DashboardFilter,
  type ParamValues,
} from '@/utils/dashboard-filters'

/**
 * The filter bar of a dashboard: one control per filter definition, in
 * definition order. The bar only collects values — the SERVER substitutes
 * them into the views' SQL ({{name}}), so every commit is a `change` the host
 * answers with query_views and whatever `params` the server resolved (the
 * host writes them back into v-model, so defaults / presets show up here).
 *
 * Commits: select / date picker / number inputs commit on their own change
 * events (a number range waits for BOTH sides); a text input commits on Enter
 * or the 查询 button. 重置 sends an empty value set (the server falls back to
 * the defaults). Dynamic enum
 * options are fetched through the `loadOptions` prop the host supplies
 * (authenticated page or embed link — the bar never talks to the API itself).
 *
 * Known limitations: a multi-select renders as 'a','b','c' server-side and an
 * empty selection as NULL (matches nothing) — mark such a filter required;
 * there is no debounce, every commit is one query_views round.
 */
const props = withDefaults(
  defineProps<{
    filters: DashboardFilter[]
    modelValue: ParamValues
    loading?: boolean
    loadOptions: (filter: DashboardFilter) => Promise<DashboardEnumOption[]>
  }>(),
  { loading: false }
)

const emit = defineEmits<{
  (e: 'update:modelValue', values: ParamValues): void
  (e: 'change', values: ParamValues): void
}>()

const { t } = useI18n()

const draft = reactive<ParamValues>({})
const optionsCache = reactive<Record<string, DashboardEnumOption[]>>({})
const optionsLoading = reactive<Record<string, boolean>>({})

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)

/** The two sides of a range-shaped value — `[a, b]` or `{start, end}` /
 *  `{min, max}` (the server takes both); null for any other shape. */
const sidesOf = (v: unknown): [unknown, unknown] | null => {
  if (Array.isArray(v)) return [v[0], v[1]]
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return [o.start ?? o.min, o.end ?? o.max]
  }
  return null
}

/** Whether a RANGE draft entry is whole enough to send: both sides set. An
 *  empty or half-entered one (`[10, '']`, the user still typing the other
 *  side) is not — the server answers a one-sided range with 400
 *  param_number_invalid, and a commit that carried it failed every OTHER
 *  filter's query too (DASHF-21 follow-up). */
const isWholeRange = (v: unknown): boolean => {
  const r = sidesOf(v)
  return r !== null && !isEmpty(r[0]) && !isEmpty(r[1])
}

/** A range value as `[a, b]`. */
const rangeOf = (name: string): [unknown, unknown] | undefined => {
  const v = draft[name]
  return isEmpty(v) ? undefined : (sidesOf(v) ?? undefined)
}

/** Is `name` a range filter's parameter? */
const isRangeName = (name: string): boolean =>
  props.filters.some((f) => f.name === name && isRangeFilter(f))

/** Replace the draft with the host's values (what the charts show). A range
 *  the user is still typing keeps its half: the host never saw it, so the
 *  write-back would otherwise wipe what they typed. */
const resetDraft = (values: ParamValues | undefined) => {
  const pending = Object.entries(draft).filter(
    ([name, v]) => isRangeName(name) && !isEmpty(v) && !isWholeRange(v)
  )
  for (const key of Object.keys(draft)) delete draft[key]
  Object.assign(draft, values ?? {}, Object.fromEntries(pending))
}

watch(
  () => props.modelValue,
  (v) => resetDraft(v),
  { immediate: true, deep: true }
)

const setRange = (name: string, v: unknown) => {
  if (isEmpty(v)) delete draft[name]
  else draft[name] = v
  commit()
}

const setDraft = (name: string, v: unknown) => {
  if (isEmpty(v)) delete draft[name]
  else draft[name] = v
}

const setValue = (name: string, v: unknown) => {
  setDraft(name, v)
  commit()
}

/** One side of a number range: kept in the draft, committed once both sides
 *  are set (a half range would be rejected by the server anyway). Clearing
 *  the last side drops the entry and commits, like any other control — a
 *  `['', '']` shell used to linger in the draft and poison every commit. */
const setNumberSide = (name: string, side: 0 | 1, v: number | undefined) => {
  const current = rangeOf(name) ?? ['', '']
  const next: [unknown, unknown] = side === 0 ? [v ?? '', current[1]] : [current[0], v ?? '']
  if (isEmpty(next[0]) && isEmpty(next[1])) {
    delete draft[name]
    commit()
    return
  }
  draft[name] = next
  if (isWholeRange(next)) commit()
}

const textOf = (name: string): string => (draft[name] == null ? '' : String(draft[name]))

function commit() {
  const values: ParamValues = {}
  for (const [name, v] of Object.entries(draft)) {
    // a range still being typed (or cleared) is left out, not sent
    if (isRangeName(name) && !isWholeRange(v)) continue
    values[name] = v
  }
  emit('update:modelValue', values)
  emit('change', values)
}

const reset = () => {
  resetDraft({})
  commit()
}

// --- dynamic enum options ----------------------------------------------------

// An embed link's content carries `dynamic` instead of the option SQL —
// without the flag the bar never asked and the dropdown stayed empty.
const dynamicFilters = computed(() => props.filters.filter(isDynamicEnum))

const loadDynamic = async () => {
  for (const f of dynamicFilters.value) {
    if (optionsCache[f.name] || optionsLoading[f.name]) continue
    optionsLoading[f.name] = true
    try {
      optionsCache[f.name] = await props.loadOptions(f)
    } catch {
      optionsCache[f.name] = []
    } finally {
      optionsLoading[f.name] = false
    }
  }
}

watch(dynamicFilters, loadDynamic, { immediate: true })

const optionsOf = (f: DashboardFilter): DashboardEnumOption[] =>
  f.options && f.options.length ? f.options : (optionsCache[f.name] ?? [])

const placeholder = computed(() => t('dashboard.filter_placeholder'))
</script>

<template>
  <div class="filter-bar">
    <div v-for="f in filters" :key="f.name" class="filter-item">
      <span class="filter-label" :title="f.label">{{ f.label }}</span>

      <el-select
        v-if="f.type === 'enum'"
        :model-value="draft[f.name]"
        :multiple="!!f.multiple"
        :collapse-tags="!!f.multiple"
        :collapse-tags-tooltip="!!f.multiple"
        :placeholder="placeholder"
        :loading="!!optionsLoading[f.name]"
        filterable
        clearable
        class="filter-control"
        @update:model-value="(v: unknown) => setValue(f.name, v)"
      >
        <el-option v-for="o in optionsOf(f)" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>

      <el-date-picker
        v-else-if="f.type === 'date_range'"
        :model-value="rangeOf(f.name)"
        type="daterange"
        value-format="YYYY-MM-DD"
        :start-placeholder="t('dashboard.filter_start')"
        :end-placeholder="t('dashboard.filter_end')"
        range-separator="-"
        unlink-panels
        class="filter-control filter-date"
        @update:model-value="(v: unknown) => setRange(f.name, v)"
      />

      <div v-else-if="f.type === 'number_range'" class="filter-range">
        <el-input-number
          :model-value="(rangeOf(f.name)?.[0] as number | undefined) ?? undefined"
          :controls="false"
          :placeholder="t('dashboard.filter_min')"
          class="filter-control filter-number"
          @change="(v: number | undefined) => setNumberSide(f.name, 0, v)"
        />
        <span class="filter-sep">-</span>
        <el-input-number
          :model-value="(rangeOf(f.name)?.[1] as number | undefined) ?? undefined"
          :controls="false"
          :placeholder="t('dashboard.filter_max')"
          class="filter-control filter-number"
          @change="(v: number | undefined) => setNumberSide(f.name, 1, v)"
        />
      </div>

      <el-input
        v-else
        :model-value="textOf(f.name)"
        :placeholder="t('dashboard.filter_text_placeholder')"
        clearable
        class="filter-control"
        @update:model-value="(v: string) => setDraft(f.name, v)"
        @keyup.enter="commit"
        @clear="setValue(f.name, '')"
      />
    </div>

    <div class="filter-actions">
      <el-button type="primary" size="small" :loading="loading" @click="commit">
        {{ t('dashboard.filter_query') }}
      </el-button>
      <el-button size="small" secondary :disabled="loading" @click="reset">
        {{ t('dashboard.filter_reset') }}
      </el-button>
    </div>
  </div>
</template>

<style lang="less" scoped>
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 16px;
  row-gap: 8px;
  padding: 8px 24px;
  background: #fff;
  border-bottom: 1px solid rgba(31, 35, 41, 0.15);
}

.filter-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.filter-label {
  font-size: 14px;
  line-height: 22px;
  color: #1f2329;
  white-space: nowrap;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.filter-control {
  width: 200px;
}

.filter-date {
  width: 260px;
}

.filter-range {
  display: flex;
  align-items: center;
  gap: 4px;
}

.filter-number {
  width: 120px;
}

.filter-sep {
  color: #646a73;
}

.filter-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
</style>

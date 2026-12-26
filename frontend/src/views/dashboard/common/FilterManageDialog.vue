<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import cloneDeep from 'lodash/cloneDeep'
import { datasourceApi } from '@/api/datasource'
import {
  DATE_PRESETS,
  FILTER_NAME_RE,
  FILTER_TYPES,
  filterTypeKey,
  filterTypeLabel,
  newFilter,
  type DashboardEnumOption,
  type DashboardFilter,
} from '@/utils/dashboard-filters'

/**
 * Manage a dashboard's filter definitions: add / edit / remove / reorder.
 * The dialog works on a copy; 保存 hands the whole list to the owner (the
 * editor toolbar writes it to the store, one undo step) — the server
 * validates the same rules again on save (dashboard-params normalizeFilters).
 *
 * Form notes: the parameter name is what the view SQL references (`{{name}}`);
 * renaming a filter breaks the views that referenced the old name. A static
 * option list is one option per line, `value` or `value|label`; a dynamic
 * list is a datasource + SQL whose first column is the value (second = label).
 */
const props = defineProps<{ modelValue: DashboardFilter[] }>()
const emit = defineEmits<{
  (e: 'update:modelValue', filters: DashboardFilter[]): void
  (e: 'change'): void
}>()

const { t } = useI18n()
const visible = ref(false)
const filters = ref<DashboardFilter[]>([])
const editing = ref<DashboardFilter | null>(null)
const isNew = ref(true)
const editIndex = ref(-1)
const datasources = ref<{ id: number; name: string }[]>([])

const form = reactive({
  optionSource: 'static' as 'static' | 'dynamic',
  optionsText: '',
  preset: '' as string,
  range: [] as string[],
  numMin: undefined as number | undefined,
  numMax: undefined as number | undefined,
})

const open = () => {
  filters.value = cloneDeep(props.modelValue ?? [])
  editing.value = null
  visible.value = true
  loadDatasources()
}

const loadDatasources = async () => {
  if (datasources.value.length) return
  try {
    const rows: Array<{ id: number; name: string }> = await datasourceApi.list()
    datasources.value = (rows ?? []).map((r) => ({ id: r.id, name: r.name }))
  } catch {
    datasources.value = []
  }
}

const resetForm = () => {
  form.optionSource = 'static'
  form.optionsText = ''
  form.preset = ''
  form.range = []
  form.numMin = undefined
  form.numMax = undefined
}

const optionsFromText = (text: string): DashboardEnumOption[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [value, label] = line.split('|')
      return { value: (value ?? '').trim(), label: (label ?? value ?? '').trim() }
    })
    .filter((o) => o.value !== '')

const textFromOptions = (options?: DashboardEnumOption[]): string =>
  (options ?? [])
    .map((o) => (o.label && o.label !== o.value ? `${o.value}|${o.label}` : o.value))
    .join('\n')

const toRange = (v: unknown): [string, string] | null =>
  Array.isArray(v) && v.length >= 2 ? [String(v[0]), String(v[1])] : null

const isPreset = (v: unknown): boolean =>
  typeof v === 'string' && (DATE_PRESETS as readonly string[]).includes(v)

const loadForm = (f: DashboardFilter) => {
  resetForm()
  if (f.type === 'enum') {
    if (f.optionSql) {
      form.optionSource = 'dynamic'
    } else {
      form.optionSource = 'static'
      form.optionsText = textFromOptions(f.options)
    }
  }
  if (f.type === 'date_range') {
    if (isPreset(f.default)) form.preset = f.default as string
    else {
      form.preset = 'custom'
      form.range = toRange(f.default) ?? []
    }
  }
  if (f.type === 'number_range') {
    const r = toRange(f.default)
    form.numMin = r ? Number(r[0]) : undefined
    form.numMax = r ? Number(r[1]) : undefined
  }
}

const startAdd = () => {
  editing.value = newFilter('enum')
  isNew.value = true
  editIndex.value = -1
  resetForm()
}

const startEdit = (f: DashboardFilter, index: number) => {
  editing.value = cloneDeep(f)
  isNew.value = false
  editIndex.value = index
  loadForm(f)
}

const cancelEdit = () => {
  editing.value = null
}

const removeAt = (index: number) => {
  filters.value.splice(index, 1)
}

const move = (index: number, dir: -1 | 1) => {
  const target = index + dir
  if (target < 0 || target >= filters.value.length) return
  const list = filters.value
  const [item] = list.splice(index, 1)
  list.splice(target, 0, item)
}

const warn = (key: string) => ElMessage.warning(t(key))

/** A dynamic enum edits `optionSql` in place — give it a shell first. */
const ensureOptionSql = () => {
  const f = editing.value
  if (f && !f.optionSql) f.optionSql = { datasource: undefined as unknown as number, sql: '' }
}

const onTypeChange = () => {
  resetForm()
  const f = editing.value
  if (!f) return
  f.default = undefined
  delete f.optionSql
  delete f.multiple
  delete f.options
}

const onSourceChange = (v: string | number | boolean | undefined) => {
  const f = editing.value
  if (!f) return
  f.default = undefined
  if (v === 'dynamic') ensureOptionSql()
}

/** Validate the row and fold it into the working list (a trimmed copy: no
 *  leftovers of another type, no empty optional keys). */
const saveFilter = () => {
  const f = editing.value
  if (!f) return
  f.name = (f.name ?? '').trim()
  f.label = (f.label ?? '').trim()
  if (!FILTER_NAME_RE.test(f.name)) return warn('dashboard.filter_name_invalid')
  if (filters.value.some((x, i) => x.name === f.name && i !== editIndex.value)) {
    return warn('dashboard.filter_name_duplicate')
  }
  if (!f.label) return warn('dashboard.filter_label_required')
  const out: DashboardFilter = { id: f.id, name: f.name, label: f.label, type: f.type }
  if (f.required) out.required = true
  if (f.type === 'enum') {
    if (form.optionSource === 'dynamic') {
      const ds = f.optionSql
      if (!ds || !ds.datasource || !(ds.sql ?? '').trim()) {
        return warn('dashboard.filter_option_sql_invalid')
      }
      out.optionSql = { datasource: Number(ds.datasource), sql: ds.sql }
      if (f.default != null && String(f.default).trim() !== '')
        out.default = String(f.default).trim()
    } else {
      const options = optionsFromText(form.optionsText)
      if (!options.length) return warn('dashboard.filter_options_required')
      out.options = options
      const allowed = new Set(options.map((o) => o.value))
      if (f.multiple) {
        const list = (Array.isArray(f.default) ? f.default : f.default ? [f.default] : [])
          .map(String)
          .filter((v) => allowed.has(v))
        if (list.length) out.default = list
      } else if (f.default != null && f.default !== '') {
        if (!allowed.has(String(f.default))) return warn('dashboard.param_enum_invalid')
        out.default = String(f.default)
      }
    }
    if (f.multiple) out.multiple = true
  } else if (f.type === 'date_range') {
    if (form.preset === 'custom') {
      if (form.range.length === 2) out.default = [form.range[0], form.range[1]]
    } else if (form.preset) {
      out.default = form.preset
    }
  } else if (f.type === 'number_range') {
    if (form.numMin != null && form.numMax != null) out.default = [form.numMin, form.numMax]
  } else if (typeof f.default === 'string' && f.default.trim() !== '') {
    out.default = f.default.trim()
  }
  if (isNew.value) filters.value.push(out)
  else filters.value[editIndex.value] = out
  editing.value = null
}

const saveAll = () => {
  emit('update:modelValue', cloneDeep(filters.value))
  emit('change')
  visible.value = false
}

const staticOptions = computed(() => optionsFromText(form.optionsText))
const typeOptions = computed(() =>
  FILTER_TYPES.map((type) => ({ value: type, label: t(filterTypeKey(type)) }))
)
const presetOptions = computed(() => [
  ...DATE_PRESETS.map((p) => ({ value: p, label: t('dashboard.date_preset.' + p) })),
  { value: 'custom', label: t('dashboard.date_preset.custom') },
])

defineExpose({ open })
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="t('dashboard.filter_manage')"
    width="820px"
    append-to-body
    :close-on-click-modal="false"
    class="filter-manage-dialog"
  >
    <div class="ref-tip">{{ t('dashboard.filter_ref_tip') }}</div>

    <template v-if="!editing">
      <div class="toolbar">
        <el-button type="primary" size="small" @click="startAdd">
          {{ t('dashboard.filter_add') }}
        </el-button>
      </div>
      <el-table :data="filters" size="small" empty-text=" ">
        <el-table-column :label="t('dashboard.filter_name')" prop="name" min-width="140" />
        <el-table-column :label="t('dashboard.filter_label')" prop="label" min-width="140" />
        <el-table-column :label="t('dashboard.filter_type')" min-width="110">
          <template #default="{ row }">{{ filterTypeLabel(t, row) }}</template>
        </el-table-column>
        <el-table-column :label="t('dashboard.filter_required')" width="70" align="center">
          <template #default="{ row }">
            <span v-if="row.required">✓</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('dashboard.operation')" width="170" align="center">
          <template #default="{ $index }">
            <el-button
              link
              type="primary"
              size="small"
              :disabled="$index === 0"
              @click="move($index, -1)"
              >↑</el-button
            >
            <el-button
              link
              type="primary"
              size="small"
              :disabled="$index === filters.length - 1"
              @click="move($index, 1)"
              >↓</el-button
            >
            <el-button link type="primary" size="small" @click="startEdit(filters[$index], $index)">
              {{ t('dashboard.edit') }}
            </el-button>
            <el-button link type="danger" size="small" @click="removeAt($index)">
              {{ t('dashboard.delete') }}
            </el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="!filters.length" class="empty">{{ t('dashboard.filter_empty') }}</div>
    </template>

    <el-form v-else :model="editing" label-width="110px" class="filter-form">
      <el-form-item :label="t('dashboard.filter_name')">
        <el-input
          v-model="editing.name"
          :placeholder="t('dashboard.filter_name_placeholder')"
          maxlength="64"
        />
      </el-form-item>
      <el-form-item :label="t('dashboard.filter_label')">
        <el-input v-model="editing.label" maxlength="64" />
      </el-form-item>
      <el-form-item :label="t('dashboard.filter_type')">
        <el-select v-model="editing.type" @change="onTypeChange">
          <el-option v-for="o in typeOptions" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
      </el-form-item>
      <el-form-item :label="t('dashboard.filter_required')">
        <el-switch v-model="editing.required" />
      </el-form-item>

      <template v-if="editing.type === 'enum'">
        <el-form-item :label="t('dashboard.filter_multiple')">
          <el-switch v-model="editing.multiple" />
        </el-form-item>
        <el-form-item :label="t('dashboard.filter_option_source')">
          <el-radio-group v-model="form.optionSource" @change="onSourceChange">
            <el-radio value="static">{{ t('dashboard.filter_option_source_static') }}</el-radio>
            <el-radio value="dynamic">{{ t('dashboard.filter_option_source_dynamic') }}</el-radio>
          </el-radio-group>
        </el-form-item>
        <template v-if="form.optionSource === 'static'">
          <el-form-item :label="t('dashboard.filter_options')">
            <el-input
              v-model="form.optionsText"
              type="textarea"
              :rows="4"
              :placeholder="t('dashboard.filter_options_tip')"
            />
          </el-form-item>
          <el-form-item :label="t('dashboard.filter_default')">
            <el-select
              v-if="editing.multiple"
              v-model="editing.default"
              multiple
              collapse-tags
              filterable
              allow-create
              :placeholder="t('dashboard.filter_placeholder')"
            >
              <el-option
                v-for="o in staticOptions"
                :key="o.value"
                :label="o.label"
                :value="o.value"
              />
            </el-select>
            <el-select
              v-else
              v-model="editing.default"
              clearable
              filterable
              :placeholder="t('dashboard.filter_placeholder')"
            >
              <el-option
                v-for="o in staticOptions"
                :key="o.value"
                :label="o.label"
                :value="o.value"
              />
            </el-select>
          </el-form-item>
        </template>
        <!-- el-radio-group emits `change` on nextTick, AFTER the re-render its
             v-model triggers — on a NEW filter `optionSql` is only installed by
             onSourceChange, so the branch must not dereference it until then. -->
        <template v-else-if="editing.optionSql">
          <el-form-item :label="t('dashboard.filter_datasource')">
            <el-select
              v-model="editing.optionSql!.datasource"
              :placeholder="t('dashboard.filter_placeholder')"
            >
              <el-option v-for="d in datasources" :key="d.id" :label="d.name" :value="d.id" />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('dashboard.filter_option_sql')">
            <el-input
              v-model="editing.optionSql!.sql"
              type="textarea"
              :rows="3"
              :placeholder="t('dashboard.filter_option_sql_placeholder')"
            />
          </el-form-item>
          <el-form-item :label="t('dashboard.filter_default')">
            <el-input
              v-model="editing.default"
              :placeholder="t('dashboard.filter_default_optional')"
              maxlength="200"
            />
          </el-form-item>
        </template>
      </template>

      <template v-else-if="editing.type === 'date_range'">
        <el-form-item :label="t('dashboard.filter_default')">
          <el-select v-model="form.preset" style="width: 200px">
            <el-option
              v-for="o in presetOptions"
              :key="o.value"
              :label="o.label"
              :value="o.value"
            />
          </el-select>
          <el-date-picker
            v-if="form.preset === 'custom'"
            v-model="form.range"
            type="daterange"
            value-format="YYYY-MM-DD"
            range-separator="-"
            :start-placeholder="t('dashboard.filter_start')"
            :end-placeholder="t('dashboard.filter_end')"
            style="margin-left: 8px"
          />
        </el-form-item>
      </template>

      <template v-else-if="editing.type === 'number_range'">
        <el-form-item :label="t('dashboard.filter_default')">
          <el-input-number
            v-model="form.numMin"
            :controls="false"
            :placeholder="t('dashboard.filter_min')"
            style="width: 140px"
          />
          <span style="margin: 0 8px">-</span>
          <el-input-number
            v-model="form.numMax"
            :controls="false"
            :placeholder="t('dashboard.filter_max')"
            style="width: 140px"
          />
        </el-form-item>
      </template>

      <el-form-item v-else :label="t('dashboard.filter_default')">
        <el-input
          v-model="editing.default"
          :placeholder="t('dashboard.filter_default_optional')"
          maxlength="200"
        />
      </el-form-item>

      <div class="form-actions">
        <el-button size="small" secondary @click="cancelEdit">{{ t('common.cancel') }}</el-button>
        <el-button size="small" type="primary" @click="saveFilter">{{
          t('dashboard.filter_save')
        }}</el-button>
      </div>
    </el-form>

    <template #footer>
      <el-button secondary @click="visible = false">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" @click="saveAll">{{ t('common.save') }}</el-button>
    </template>
  </el-dialog>
</template>

<style lang="less" scoped>
.ref-tip {
  font-size: 12px;
  line-height: 18px;
  color: #646a73;
  background: #f5f6f7;
  border-radius: 6px;
  padding: 8px 12px;
  margin-bottom: 12px;
}

.toolbar {
  margin-bottom: 8px;
}

.empty {
  text-align: center;
  color: #8f959e;
  font-size: 13px;
  padding: 16px 0;
}

.filter-form {
  margin-top: 8px;
  padding: 16px 16px 0;
  background: #fafafa;
  border-radius: 8px;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-bottom: 16px;
}
</style>

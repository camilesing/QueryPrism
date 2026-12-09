<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import icon_delete from '@/assets/svg/icon_delete.svg'
import { chartStyleApi, type ChartStylePreset, type RestyleOutcome } from '@/api/chart-style'
import {
  emptyStyle,
  getStyleValue,
  propsForType,
  resolveChartStyle,
  setStyleValue,
  type ChartStyle,
  type ChartStyleProp,
  type ChartStyleType,
  type StyleableChart,
} from './chart-style'

/**
 * ChartStylePanel — the one styling surface for every chart: an AI input (one
 * natural-language request → the server's whitelisted style), manual editors
 * generated from the property list, and the workspace's saved styles.
 *
 * The panel owns a DRAFT and never persists anything itself. It tells the
 * parent what to do with it:
 *   - `preview(next)` after every change — the parent applies it to its chart
 *     so the change is visible at once (a chat record's in-memory chart, a
 *     dashboard view's `chart`);
 *   - `persist(next)` when it closes with manual edits still unsaved — a chat
 *     record is written through its own route, a dashboard view rides on the
 *     dashboard's Save.
 * The `restyle` prop performs an AI round; the parent persists that result
 * itself (a record inside the same call) and the panel only drafts it.
 */
const props = defineProps<{
  modelValue: boolean
  chart: StyleableChart
  restyle: (instruction: string) => Promise<RestyleOutcome>
}>()

const emit = defineEmits(['update:modelValue', 'preview', 'persist'])

const { t, locale } = useI18n()
const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

const draft = reactive<{ type: ChartStyleType; title: string; style: ChartStyle }>({
  type: 'table',
  title: '',
  style: {},
})
/** Manual edits since the last AI round that the parent has not persisted. */
let dirty = false

type Next = { type: ChartStyleType; title: string; style: ChartStyle }
const snapshot = (): Next => ({
  type: draft.type,
  title: draft.title,
  style: draft.style,
})

/** The draft follows the chart every time the panel opens. */
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    draft.type = props.chart.type
    draft.title = props.chart.title
    draft.style = props.chart.style
    dirty = false
    instruction.value = ''
  }
)

/** A manual edit previews at once and is written when the panel closes. */
function touch() {
  dirty = true
  emit('preview', snapshot())
}

// --- AI restyle ------------------------------------------------------------

const instruction = ref('')
const generating = ref(false)
const QUICK_PROMPTS = ['blue', 'labels', 'rounded', 'dark', 'minimal', 'pastel']

async function generate(text?: string) {
  const prompt = (text ?? instruction.value).trim()
  if (!prompt || generating.value) return
  generating.value = true
  try {
    const outcome = await props.restyle(prompt)
    draft.type = outcome.type as ChartStyleType
    draft.title = outcome.title
    draft.style = resolveChartStyle(outcome.style, outcome.type)
    // the parent already applied + persisted this result inside restyle()
    dirty = false
    instruction.value = ''
  } catch (e) {
    // request.ts already surfaced the server's message
    console.error('chart restyle failed', e)
  } finally {
    generating.value = false
  }
}

// --- manual editors --------------------------------------------------------

const editors = computed<ChartStyleProp[]>(() => propsForType(draft.type))
const word = (w: { zh: string; en: string }) =>
  String(locale.value).toLowerCase().startsWith('zh') ? w.zh : w.en

function setProp(prop: ChartStyleProp, value: unknown) {
  draft.style = setStyleValue(draft.style, prop.path, value)
  touch()
}

function numberValue(prop: ChartStyleProp): number {
  const v = getStyleValue(draft.style, prop.path)
  return typeof v === 'number' ? v : (prop.min ?? 0)
}

function setPalette(index: number, color: string | null) {
  const list = [...(draft.style.palette ?? [])]
  if (color) list[index] = color
  else list.splice(index, 1)
  draft.style = setStyleValue(draft.style, 'palette', list.length > 0 ? list : null)
  touch()
}

function addColor() {
  const stock = ['#2563EB', '#0891B2', '#64748B', '#16A34A', '#F59E0B', '#DC2626']
  setPalette(
    (draft.style.palette ?? []).length,
    stock[(draft.style.palette?.length ?? 0) % stock.length]
  )
}

function resetStyle() {
  draft.style = {}
  touch()
}

// --- saved styles ----------------------------------------------------------

const presets = ref<ChartStylePreset[]>([])
const presetName = ref('')

async function loadPresets() {
  try {
    presets.value = (await chartStyleApi.presets(draft.type)) ?? []
  } catch {
    presets.value = []
  }
}

watch(
  () => [props.modelValue, draft.type],
  ([open]) => {
    if (open) loadPresets()
  }
)

async function savePreset() {
  const name = presetName.value.trim()
  if (!name || emptyStyle(draft.style)) {
    ElMessage.warning(t('chart_style.preset_need_name'))
    return
  }
  await chartStyleApi.savePreset({
    name,
    chart_type: draft.type,
    style: draft.style,
  })
  presetName.value = ''
  ElMessage.success(t('common.save_success'))
  loadPresets()
}

function applyPreset(preset: ChartStylePreset) {
  draft.style = resolveChartStyle(preset.style, draft.type)
  touch()
}

async function removePreset(preset: ChartStylePreset) {
  try {
    await ElMessageBox.confirm(t('chart_style.preset_delete_confirm', { name: preset.name }), {
      confirmButtonType: 'danger',
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
      customClass: 'confirm-no_icon',
      autofocus: false,
    })
  } catch {
    return
  }
  await chartStyleApi.removePreset(preset.id)
  loadPresets()
}

/** The colors a saved style is previewed with. */
function swatchesOf(style: Record<string, unknown>): string[] {
  const s = style as ChartStyle
  if (s.palette?.length) return s.palette.slice(0, 6)
  return s.background && s.background !== 'transparent' ? [s.background] : []
}

function onClosed() {
  if (dirty) {
    dirty = false
    emit('persist', snapshot())
  }
}
</script>

<template>
  <el-drawer
    v-model="visible"
    :title="t('chart_style.title')"
    direction="rtl"
    size="400px"
    append-to-body
    class="chart-style-drawer"
    @closed="onClosed"
  >
    <div class="style-panel">
      <section>
        <div class="section-title">{{ t('chart_style.ai_section') }}</div>
        <el-input
          v-model="instruction"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 4 }"
          maxlength="500"
          :placeholder="t('chart_style.placeholder')"
          @keydown.enter.exact.prevent="generate()"
        />
        <div class="chips">
          <el-tag
            v-for="p in QUICK_PROMPTS"
            :key="p"
            class="chip"
            effect="plain"
            @click="generate(t('chart_style.prompt.' + p))"
          >
            {{ t('chart_style.prompt.' + p) }}
          </el-tag>
        </div>
        <el-button
          type="primary"
          class="generate-btn"
          :loading="generating"
          :disabled="!instruction.trim()"
          @click="generate()"
        >
          {{ t('chart_style.generate') }}
        </el-button>
      </section>

      <section>
        <div class="section-title">{{ t('chart_style.props_section') }}</div>
        <el-form label-position="top" size="small" @submit.prevent>
          <el-form-item :label="t('chart_style.title_text')">
            <el-input v-model="draft.title" maxlength="200" @change="touch" />
          </el-form-item>
          <el-form-item v-for="prop in editors" :key="prop.path" :label="word(prop.label)">
            <div v-if="prop.type === 'palette'" class="palette-editor">
              <div v-for="(color, i) in draft.style.palette ?? []" :key="i" class="palette-swatch">
                <el-color-picker
                  :model-value="color"
                  @update:model-value="(v: string) => setPalette(i, v)"
                />
                <el-icon class="swatch-delete" @click="setPalette(i, null)">
                  <icon_delete />
                </el-icon>
              </div>
              <el-button v-if="(draft.style.palette?.length ?? 0) < 6" text @click="addColor">
                {{ t('chart_style.add_color') }}
              </el-button>
            </div>
            <div v-else-if="prop.type === 'background'" class="background-editor">
              <el-switch
                :model-value="getStyleValue(draft.style, prop.path) === 'transparent'"
                :active-text="t('chart_style.transparent')"
                @update:model-value="
                  (v: string | number | boolean) => setProp(prop, v ? 'transparent' : null)
                "
              />
              <el-color-picker
                :model-value="(getStyleValue(draft.style, prop.path) as string) ?? '#FFFFFF'"
                :disabled="getStyleValue(draft.style, prop.path) === 'transparent'"
                @update:model-value="(v: string) => setProp(prop, v)"
              />
            </div>
            <el-color-picker
              v-else-if="prop.type === 'color'"
              :model-value="getStyleValue(draft.style, prop.path) as string"
              @update:model-value="(v: string) => setProp(prop, v)"
            />
            <el-slider
              v-else-if="prop.type === 'number'"
              class="number-editor"
              :model-value="numberValue(prop)"
              :min="prop.min"
              :max="prop.max"
              :step="prop.step ?? 1"
              @update:model-value="
                (v: number | number[]) => setProp(prop, Array.isArray(v) ? v[0] : v)
              "
            />
            <el-switch
              v-else-if="prop.type === 'boolean'"
              :model-value="getStyleValue(draft.style, prop.path) === true"
              @update:model-value="(v: string | number | boolean) => setProp(prop, !!v)"
            />
            <el-radio-group
              v-else-if="prop.type === 'position'"
              :model-value="getStyleValue(draft.style, prop.path) as string"
              size="small"
              @update:model-value="(v: string | number | boolean | undefined) => setProp(prop, v)"
            >
              <el-radio-button v-for="o in prop.options" :key="o.value" :value="o.value">
                {{ word(o.label) }}
              </el-radio-button>
            </el-radio-group>
          </el-form-item>
          <el-button v-if="!emptyStyle(draft.style)" text @click="resetStyle">
            {{ t('chart_style.reset') }}
          </el-button>
        </el-form>
      </section>

      <section>
        <div class="section-title">{{ t('chart_style.presets_section') }}</div>
        <div class="preset-save">
          <el-input
            v-model="presetName"
            maxlength="64"
            :placeholder="t('chart_style.preset_name_placeholder')"
            @keydown.enter.exact.prevent="savePreset"
          />
          <el-button :disabled="emptyStyle(draft.style)" @click="savePreset">
            {{ t('chart_style.save_preset') }}
          </el-button>
        </div>
        <div v-if="!presets.length" class="preset-empty">{{ t('chart_style.no_presets') }}</div>
        <div
          v-for="preset in presets"
          :key="preset.id"
          class="preset-item"
          @click="applyPreset(preset)"
        >
          <span class="swatches">
            <i v-for="(c, i) in swatchesOf(preset.style)" :key="i" :style="{ background: c }" />
          </span>
          <span class="preset-name ellipsis" :title="t('chart_style.apply_preset')">
            {{ preset.name }}
          </span>
          <el-icon v-if="preset.can_write" class="preset-delete" @click.stop="removePreset(preset)">
            <icon_delete />
          </el-icon>
        </div>
      </section>
    </div>
  </el-drawer>
</template>

<style lang="less" scoped>
.style-panel {
  section {
    margin-bottom: 24px;
  }
  .section-title {
    font-weight: 500;
    font-size: 14px;
    line-height: 22px;
    margin-bottom: 12px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 10px 0;
    .chip {
      cursor: pointer;
    }
  }
  .generate-btn {
    width: 100%;
  }
  .palette-editor {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    .palette-swatch {
      display: inline-flex;
      align-items: center;
      .swatch-delete {
        cursor: pointer;
        color: #8f959e;
        margin-left: 2px;
      }
    }
  }
  .background-editor {
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .number-editor {
    width: 100%;
    padding: 0 8px;
  }
  .preset-save {
    display: flex;
    gap: 8px;
    margin-bottom: 10px;
  }
  .preset-empty {
    color: #8f959e;
    font-size: 12px;
    line-height: 20px;
  }
  .preset-item {
    display: flex;
    align-items: center;
    height: 36px;
    padding: 0 8px;
    border-radius: 6px;
    cursor: pointer;
    &:hover {
      background: rgba(31, 35, 41, 0.1);
    }
    .swatches {
      display: inline-flex;
      i {
        width: 16px;
        height: 16px;
        border-radius: 4px;
        margin-right: 4px;
      }
    }
    .preset-name {
      flex: 1;
      margin-left: 8px;
    }
    .preset-delete {
      color: #8f959e;
      &:hover {
        color: var(--ed-color-danger);
      }
    }
  }
}
</style>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import icon_delete from '@/assets/svg/icon_delete.svg'
import { chartStyleApi, type ChartStylePreset, type RestyleOutcome } from '@/api/chart-style'
import {
  styleThemeApi,
  type StyleTheme as ThemeTokens,
  type StyleThemeRow,
  type ThemeOutcome,
  type ThemeWarning,
} from '@/api/style-theme'
import {
  PALETTE_RECOMMENDED,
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
import {
  getThemeValue,
  setThemeValue,
  THEME_PROPS,
  themeSwatches,
  type ThemeProp,
} from './style-theme'

/**
 * ChartStylePanel — the one styling surface for every chart: an AI input (a
 * natural-language request → a design-token THEME grounded by the admin's
 * Agent Skills, or a one-chart restyle), manual editors generated from the
 * property list, the theme's token editors, and the workspace's saved styles
 * and themes.
 *
 * The panel owns a DRAFT and never persists anything itself. It tells the
 * parent what to do with it:
 *   - `preview(next)` after every change — the parent applies it to its chart
 *     so the change is visible at once (a chat record's in-memory chart, a
 *     dashboard view's `chart`);
 *   - `persist(next)` when it closes with manual edits still unsaved — a chat
 *     record is written through its own route, a dashboard view rides on the
 *     dashboard's Save.
 * The `restyle` prop performs the one-chart AI round; the parent persists that
 * result itself (a record inside the same call) and the panel only drafts it.
 * A theme is applied like a manual edit: previewed at once, persisted on close.
 *
 * Theme vs. draft (`followTheme`, the panel's explicit switch): a theme is
 * resolved for every chart type, so a type switch COULD re-apply it — but the
 * only type switch inside the panel is the one-chart restyle, whose result
 * must not be overwritten the moment it changes the type. The draft's SOURCE
 * decides: adopting a theme turns "follow theme" on (the type switch re-applies
 * the theme's style), a restyle / preset / reset turns it off (the draft is an
 * independent style and survives a type switch); manual tweaks keep the mode.
 */
const props = defineProps<{
  modelValue: boolean
  chart: StyleableChart
  /** One AI round on this chart. `pending` is the draft's unsaved manual
   *  edits (previewed only): the parent persists them BEFORE the round, so the
   *  model restyles — and keeps — what the user is looking at. */
  restyle: (
    instruction: string,
    pending?: { type: ChartStyleType; title: string; style: ChartStyle }
  ) => Promise<RestyleOutcome>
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
    session++
    draft.type = props.chart.type
    draft.title = props.chart.title
    draft.style = props.chart.style
    dirty = false
    instruction.value = ''
    draftTheme.value = null
    resolvedStyles.value = {}
    followTheme.value = false
  }
)

/** A manual edit previews at once and is written when the panel closes. A
 *  result that lands AFTER the drawer closed (a slow resolve/generate) has
 *  no close event left to persist it, so it is written directly. */
function touch() {
  if (!props.modelValue) {
    emit('persist', snapshot())
    return
  }
  dirty = true
  emit('preview', snapshot())
}

// --- AI restyle (this chart only) -------------------------------------------

const instruction = ref('')
const generating = ref(false)

async function generate(text?: string) {
  const prompt = (text ?? instruction.value).trim()
  if (!prompt || generating.value) return
  generating.value = true
  try {
    // manual edits so far were only previewed: hand them over, the parent
    // persists them before the round (a dashboard view already restyles its
    // in-memory chart and simply ignores them)
    const outcome = await props.restyle(prompt, dirty ? snapshot() : undefined)
    draft.type = outcome.type as ChartStyleType
    draft.title = outcome.title
    draft.style = resolveChartStyle(outcome.style, outcome.type)
    // an explicit, independent style: a theme draft must not overwrite it
    // when the type switch below reaches the watcher (flushed after this)
    followTheme.value = false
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

// --- theme (design tokens, grounded by the enabled Agent Skills) ------------

/** The theme draft: null until a theme is generated / applied. */
const draftTheme = ref<ThemeTokens | null>(null)
/** Whether the draft style tracks the theme (see the header): ON — a type
 *  switch re-applies the theme's style for the new type; OFF — the draft is an
 *  independent style. Set by the draft's source; the user can flip it. */
const followTheme = ref(false)
const themeName = ref('')
const themeWarnings = ref<ThemeWarning[]>([])
const themeSkills = ref<string[]>([])
const themeGenerating = ref(false)
/** The chart styles the server resolved the draft theme into, per type. */
const resolvedStyles = ref<ThemeOutcome['resolved_styles']>({})
const savedThemes = ref<StyleThemeRow[]>([])
const saveName = ref('')
const THEME_PROMPTS = ['celadon', 'mono', 'morandi', 'dark', 'mbb']

/** The user's choice: following re-applies the theme's style for the draft's
 *  type at once (previewed, persisted on close); independent keeps the draft. */
function setFollowTheme(follow: boolean) {
  followTheme.value = follow
  if (follow && resolvedStyles.value?.[draft.type]) applyResolvedFor(draft.type)
}

/** Bumped on every open: an async theme result belongs to the session it
 *  started in — one that lands after a reopen must not land on the new draft. */
let session = 0

/** Adopt a theme outcome: tokens, name, advisory contrast codes, and the
 *  chart style it resolves to for the draft's type — the draft follows it. */
function adoptTheme(outcome: ThemeOutcome, keepName = false) {
  draftTheme.value = outcome.theme
  followTheme.value = true
  if (!keepName || !themeName.value) themeName.value = outcome.name ?? ''
  themeWarnings.value = outcome.warnings ?? []
  themeSkills.value = outcome.skills ?? []
  resolvedStyles.value = outcome.resolved_styles ?? {}
  applyResolvedFor(draft.type)
}

function applyResolvedFor(type: ChartStyleType) {
  const style = resolvedStyles.value?.[type]
  draft.style = resolveChartStyle(style ?? {}, type)
  touch()
}

async function generateTheme(text?: string) {
  const prompt = (text ?? instruction.value).trim()
  if (!prompt || themeGenerating.value) return
  const started = session
  themeGenerating.value = true
  try {
    const outcome = await styleThemeApi.generate({
      instruction: prompt,
      // a follow-up request refines the draft instead of starting over
      base_theme: draftTheme.value ?? undefined,
    })
    if (started !== session) return
    adoptTheme(outcome)
    instruction.value = ''
  } catch (e) {
    console.error('theme generation failed', e)
  } finally {
    themeGenerating.value = false
  }
}

function applySavedTheme(row: StyleThemeRow) {
  adoptTheme({
    name: row.name,
    theme: row.theme,
    warnings: row.warnings,
    resolved_styles: row.resolved_styles,
    skills: row.skills,
  })
}

let resolveTimer: ReturnType<typeof setTimeout> | undefined
/** A token edit previews through the server's resolve (one mapping, no
 *  client mirror), debounced while a slider is dragged. */
function setToken(prop: ThemeProp, value: unknown) {
  if (!draftTheme.value) return
  draftTheme.value = setThemeValue(draftTheme.value, prop.path, value)
  if (resolveTimer) clearTimeout(resolveTimer)
  const started = session
  resolveTimer = setTimeout(async () => {
    if (!draftTheme.value) return
    try {
      const outcome = await styleThemeApi.resolve(draftTheme.value)
      if (started !== session) return
      adoptTheme({ ...outcome, name: themeName.value }, true)
    } catch (e) {
      console.error('theme resolve failed', e)
    }
  }, 250)
}

function tokenNumber(prop: ThemeProp): number {
  const v = getThemeValue(draftTheme.value, prop.path)
  return typeof v === 'number' ? v : (prop.min ?? 0)
}

function setTokenPalette(index: number, color: string | null) {
  const list = [...(draftTheme.value?.colors.data ?? [])]
  if (color) list[index] = color
  else list.splice(index, 1)
  setToken(
    THEME_PROPS.find((p) => p.path === 'colors.data')!,
    list.length > 0 ? list : []
  )
}

function addTokenColor() {
  const stock = ['#2563EB', '#0891B2', '#64748B', '#16A34A', '#F59E0B', '#DC2626']
  setTokenPalette(
    draftTheme.value?.colors.data.length ?? 0,
    stock[(draftTheme.value?.colors.data.length ?? 0) % stock.length]
  )
}

async function loadThemes() {
  try {
    savedThemes.value = (await styleThemeApi.list()) ?? []
  } catch {
    savedThemes.value = []
  }
}

async function saveTheme() {
  const name = saveName.value.trim() || themeName.value.trim()
  if (!name || !draftTheme.value) {
    ElMessage.warning(t('chart_style.theme_need_name'))
    return
  }
  await styleThemeApi.save({ name, theme: draftTheme.value, skills: themeSkills.value })
  themeName.value = name
  saveName.value = ''
  ElMessage.success(t('common.save_success'))
  loadThemes()
}

async function removeTheme(row: StyleThemeRow) {
  try {
    await ElMessageBox.confirm(t('chart_style.theme_delete_confirm', { name: row.name }), {
      confirmButtonType: 'danger',
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
      customClass: 'confirm-no_icon',
      autofocus: false,
    })
  } catch {
    return
  }
  await styleThemeApi.remove(row.id)
  loadThemes()
}

// --- manual editors --------------------------------------------------------

const editors = computed<ChartStyleProp[]>(() => propsForType(draft.type))
/** The draft palette is shorter than a grouped chart's common series count:
 *  the renderer derives the extra slots by lightness (expandPalette) — say
 *  so, the editor itself caps at PALETTE_RECOMMENDED swatches. */
const paletteShort = computed(
  () =>
    (draft.style.palette?.length ?? 0) > 0 &&
    (draft.style.palette?.length ?? 0) < PALETTE_RECOMMENDED
)
const word = (w: { zh: string; en: string }) =>
  String(locale.value).toLowerCase().startsWith('zh') ? w.zh : w.en
const tokenEditors = computed(() =>
  THEME_PROPS.filter((p) => {
    // type-specific tokens follow the draft's chart family
    if (p.path === 'shape.barRadius' || p.path === 'chart.stacked')
      return ['bar', 'column'].includes(draft.type)
    if (p.path === 'shape.lineWidth' || p.path === 'shape.markerSize' || p.path === 'chart.smooth')
      return draft.type === 'line'
    if (p.path === 'shape.donutHole') return draft.type === 'pie'
    return (
      draft.type !== 'table' || p.path.startsWith('colors.') || p.path.startsWith('typography.')
    )
  })
)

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
  followTheme.value = false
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
    if (open) {
      loadPresets()
      loadThemes()
      // a theme follows a type switch only while the draft tracks it
      if (followTheme.value && resolvedStyles.value?.[draft.type]) {
        applyResolvedFor(draft.type)
      }
    }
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
  followTheme.value = false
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
          @keydown.enter.exact.prevent="generateTheme()"
        />
        <div class="chips">
          <el-tag
            v-for="p in THEME_PROMPTS"
            :key="p"
            class="chip"
            effect="plain"
            @click="generateTheme(t('chart_style.theme_prompt.' + p))"
          >
            {{ t('chart_style.theme_prompt.' + p) }}
          </el-tag>
        </div>
        <div class="theme-actions">
          <el-button
            type="primary"
            class="generate-btn"
            :loading="themeGenerating"
            :disabled="!instruction.trim()"
            @click="generateTheme()"
          >
            {{ draftTheme ? t('chart_style.theme_refine') : t('chart_style.theme_generate') }}
          </el-button>
          <el-button text :loading="generating" :disabled="!instruction.trim()" @click="generate()">
            {{ t('chart_style.generate') }}
          </el-button>
        </div>

        <div v-if="draftTheme" class="theme-card">
          <div class="theme-head">
            <span class="swatches">
              <i v-for="(c, i) in themeSwatches(draftTheme)" :key="i" :style="{ background: c }" />
            </span>
            <span class="theme-name ellipsis">{{
              themeName || t('chart_style.theme_unnamed')
            }}</span>
          </div>
          <div v-if="themeSkills.length" class="theme-meta">
            {{ t('chart_style.theme_from_skills', { skills: themeSkills.join(' · ') }) }}
          </div>
          <div v-if="themeWarnings.length" class="theme-warnings">
            <el-tag v-for="w in themeWarnings" :key="w" type="warning" size="small">
              {{ t('chart_style.theme_warn.' + w) }}
            </el-tag>
          </div>
          <div class="theme-follow">
            <el-radio-group
              :model-value="followTheme ? 'follow' : 'independent'"
              size="small"
              @update:model-value="
                (v: string | number | boolean | undefined) => setFollowTheme(v === 'follow')
              "
            >
              <el-radio-button value="follow">{{ t('chart_style.theme_follow') }}</el-radio-button>
              <el-radio-button value="independent">
                {{ t('chart_style.theme_independent') }}
              </el-radio-button>
            </el-radio-group>
            <div class="theme-follow-hint">
              {{
                t(
                  followTheme
                    ? 'chart_style.theme_follow_hint'
                    : 'chart_style.theme_independent_hint'
                )
              }}
            </div>
          </div>
          <el-collapse class="theme-tokens">
            <el-collapse-item :title="t('chart_style.theme_tokens')" name="tokens">
              <el-form label-position="top" size="small" @submit.prevent>
                <el-form-item
                  v-for="prop in tokenEditors"
                  :key="prop.path"
                  :label="word(prop.label)"
                >
                  <div v-if="prop.type === 'palette'" class="palette-editor">
                    <div
                      v-for="(color, i) in draftTheme.colors.data"
                      :key="i"
                      class="palette-swatch"
                    >
                      <el-color-picker
                        :model-value="color"
                        @update:model-value="(v: string) => setTokenPalette(i, v)"
                      />
                      <el-icon class="swatch-delete" @click="setTokenPalette(i, null)">
                        <icon_delete />
                      </el-icon>
                    </div>
                    <el-button v-if="draftTheme.colors.data.length < 6" text @click="addTokenColor">
                      {{ t('chart_style.add_color') }}
                    </el-button>
                  </div>
                  <div v-else-if="prop.type === 'background'" class="background-editor">
                    <el-switch
                      :model-value="getThemeValue(draftTheme, prop.path) === 'transparent'"
                      :active-text="t('chart_style.transparent')"
                      @update:model-value="
                        (v: string | number | boolean) => setToken(prop, v ? 'transparent' : null)
                      "
                    />
                    <el-color-picker
                      :model-value="(getThemeValue(draftTheme, prop.path) as string) ?? '#FFFFFF'"
                      :disabled="getThemeValue(draftTheme, prop.path) === 'transparent'"
                      @update:model-value="(v: string) => setToken(prop, v)"
                    />
                  </div>
                  <el-color-picker
                    v-else-if="prop.type === 'color'"
                    :model-value="getThemeValue(draftTheme, prop.path) as string"
                    @update:model-value="(v: string) => setToken(prop, v)"
                  />
                  <el-slider
                    v-else-if="prop.type === 'number'"
                    class="number-editor"
                    :model-value="tokenNumber(prop)"
                    :min="prop.min"
                    :max="prop.max"
                    :step="prop.step ?? 1"
                    @update:model-value="
                      (v: number | number[]) => setToken(prop, Array.isArray(v) ? v[0] : v)
                    "
                  />
                  <el-switch
                    v-else-if="prop.type === 'boolean'"
                    :model-value="getThemeValue(draftTheme, prop.path) === true"
                    @update:model-value="(v: string | number | boolean) => setToken(prop, !!v)"
                  />
                  <el-radio-group
                    v-else-if="prop.type === 'position'"
                    :model-value="getThemeValue(draftTheme, prop.path) as string"
                    size="small"
                    @update:model-value="
                      (v: string | number | boolean | undefined) => setToken(prop, v)
                    "
                  >
                    <el-radio-button v-for="o in prop.options" :key="o.value" :value="o.value">
                      {{ word(o.label) }}
                    </el-radio-button>
                  </el-radio-group>
                </el-form-item>
              </el-form>
            </el-collapse-item>
          </el-collapse>
          <div class="preset-save theme-save">
            <el-input
              v-model="saveName"
              maxlength="64"
              :placeholder="t('chart_style.theme_save_name')"
              @keydown.enter.exact.prevent="saveTheme"
            />
            <el-button @click="saveTheme">{{ t('chart_style.theme_save') }}</el-button>
          </div>
        </div>

        <div class="theme-saved">
          <div class="section-subtitle">{{ t('chart_style.theme_saved') }}</div>
          <div v-if="!savedThemes.length" class="preset-empty">
            {{ t('chart_style.theme_no_saved') }}
          </div>
          <div
            v-for="row in savedThemes"
            :key="row.id"
            class="preset-item"
            @click="applySavedTheme(row)"
          >
            <span class="swatches">
              <i v-for="(c, i) in themeSwatches(row.theme)" :key="i" :style="{ background: c }" />
            </span>
            <span class="preset-name ellipsis" :title="t('chart_style.theme_apply')">
              {{ row.name }}
            </span>
            <el-icon v-if="row.can_write" class="preset-delete" @click.stop="removeTheme(row)">
              <icon_delete />
            </el-icon>
          </div>
        </div>
      </section>

      <section>
        <div class="section-title">{{ t('chart_style.props_section') }}</div>
        <el-form label-position="top" size="small" @submit.prevent>
          <el-form-item :label="t('chart_style.title_text')">
            <el-input v-model="draft.title" maxlength="200" @change="touch" />
          </el-form-item>
          <el-form-item v-for="prop in editors" :key="prop.path" :label="word(prop.label)">
            <template v-if="prop.type === 'palette'">
              <div class="palette-editor">
                <div
                  v-for="(color, i) in draft.style.palette ?? []"
                  :key="i"
                  class="palette-swatch"
                >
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
              <div v-if="paletteShort" class="palette-hint">
                {{ t('chart_style.palette_extended', { n: PALETTE_RECOMMENDED }) }}
              </div>
            </template>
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
  .section-subtitle {
    font-size: 12px;
    line-height: 20px;
    color: #8f959e;
    margin: 12px 0 8px;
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
  .theme-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    .generate-btn {
      flex: 1;
    }
  }
  .theme-card {
    margin-top: 12px;
    padding: 12px;
    border-radius: 8px;
    background: rgba(31, 35, 41, 0.04);
    .theme-head {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .theme-name {
      font-weight: 500;
    }
    .theme-meta {
      margin-top: 6px;
      font-size: 12px;
      line-height: 18px;
      color: #8f959e;
    }
    .theme-warnings {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .theme-follow {
      margin-top: 10px;
      .theme-follow-hint {
        margin-top: 4px;
        font-size: 12px;
        line-height: 18px;
        color: #8f959e;
      }
    }
    .theme-tokens {
      margin: 4px 0 8px;
      border: none;
    }
    .theme-save {
      margin-bottom: 0;
    }
  }
  .theme-saved {
    margin-top: 16px;
  }
  .swatches {
    display: inline-flex;
    i {
      width: 16px;
      height: 16px;
      border-radius: 4px;
      margin-right: 4px;
      border: 1px solid rgba(31, 35, 41, 0.08);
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
  .palette-hint {
    flex-basis: 100%;
    font-size: 12px;
    line-height: 18px;
    color: #8f959e;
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

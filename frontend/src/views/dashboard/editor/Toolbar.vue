<script setup lang="ts">
import { dashboardStoreWithOut } from '@/stores/dashboard/dashboard.ts'
import { storeToRefs } from 'pinia'
import ComponentButtonLabel from '@/views/dashboard/components/button-label/ComponentButtonLabel.vue'
import dvTab from '@/assets/svg/dv-tab.svg'
import dvText from '@/assets/svg/dv-text.svg'
import dvView from '@/assets/svg/dv-view.svg'
import icon_sql_outlined from '@/assets/svg/icon_sql_outlined.svg'
import icon_filter_outlined from '@/assets/svg/icon-filter_outlined.svg'
import ResourceGroupOpt from '@/views/dashboard/common/ResourceGroupOpt.vue'
import FilterManageDialog from '@/views/dashboard/common/FilterManageDialog.vue'
import { ref, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { snapshotStoreWithOut } from '@/stores/dashboard/snapshot.ts'
import icon_undo_outlined from '@/assets/svg/icon_undo_outlined.svg'
import icon_redo_outlined from '@/assets/svg/icon_redo_outlined.svg'
import icon_arrow_left_outlined from '@/assets/svg/icon_arrow-left_outlined.svg'
import { saveDashboardResource } from '@/views/dashboard/utils/canvasUtils.ts'
import ChatChartSelection from '@/views/dashboard/editor/ChatChartSelection.vue'
import icon_pc_outlined from '@/assets/svg/icon_pc_outlined.svg'
import { styleThemeApi, type StyleThemeRow } from '@/api/style-theme'
import {
  isChartStyleType,
  resolveChartStyle,
  type ChartStyleType,
} from '@/components/chart-style/chart-style'

// --- themes: one saved design-token theme for the whole canvas ----------------
const themes = ref<StyleThemeRow[]>([])
const themesLoaded = ref(false)

/** The saved themes, loaded on the first open of the menu. */
const openThemeMenu = async () => {
  if (themesLoaded.value) return
  try {
    themes.value = (await styleThemeApi.list()) ?? []
  } catch {
    themes.value = []
  }
  themesLoaded.value = true
}

/** Apply a theme to every view (the chart style the server resolved for its
 *  type) and to the canvas background; rides on the dashboard's Save and is
 *  one undo step. */
const applyTheme = (row: StyleThemeRow) => {
  let count = 0
  // the store declares the canvas arrays loosely ([] → never[]); the
  // canvas item shape is the one CanvasCore renders
  const items = componentData.value as unknown as Array<{ id: number; component: string }>
  const viewInfo = canvasViewInfo.value as Record<string, { chart?: Record<string, unknown> }>
  for (const item of items) {
    if (item.component !== 'SQView') continue
    const chart = viewInfo[item.id]?.chart
    if (!chart) continue
    const type: ChartStyleType = isChartStyleType(chart.type)
      ? chart.type
      : isChartStyleType(chart.sourceType)
        ? chart.sourceType
        : 'table'
    const style = row.resolved_styles?.[type]
    if (!style) continue
    chart.style = resolveChartStyle(style, type)
    count++
  }
  canvasStyleData.value = {
    ...canvasStyleData.value,
    background: row.theme.dashboard?.background ?? row.theme.colors.background,
    theme: { id: row.id, name: row.name },
  }
  snapshotStore.recordSnapshot()
  ElMessage({
    type: 'success',
    message: t('dashboard.theme_applied', { name: row.name, count }),
  })
}
const fullScreeRef = ref(null)
const { t } = useI18n()
const dashboardStore = dashboardStoreWithOut()
const { dashboardInfo, fullscreenFlag, componentData, canvasViewInfo, canvasStyleData, filters } =
  storeToRefs(dashboardStore)

const snapshotStore = snapshotStoreWithOut()
const { snapshotIndex } = storeToRefs(snapshotStore)
const emits = defineEmits(['addComponents', 'addSqlView'])
const resourceGroupOptRef = ref(null)
const chatChartSelectionRef = ref(null)
const filterDialogRef = ref<InstanceType<typeof FilterManageDialog> | null>(null)

/** The management dialog hands the whole list back: it replaces the store's
 *  filters (saved with the canvas) and is one undo step. */
const onFiltersChange = () => {
  snapshotStore.recordSnapshot()
}

const openFilterDialog = () => {
  filterDialogRef.value?.open()
}
const openViewDialog = () => {
  // @ts-expect-error  @typescript-eslint/ban-ts-comment
  chatChartSelectionRef.value?.dialogInit()
}

import SQFullscreen from '@/views/dashboard/common/SQFullscreen.vue'

let nameEdit = ref(false)
let inputName = ref('')
let nameInput = ref(null)

const onDvNameChange = () => {}

const saveCanvasWithCheck = () => {
  if (dashboardInfo.value.dataState === 'prepare') {
    const createParams = {
      name: dashboardInfo.value.name,
      pid: props.baseParams?.pid,
      opt: 'newLeaf',
      nodeType: 'leaf',
      parentSelect: true,
    }
    // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
    resourceGroupOptRef.value?.optInit(createParams)
  } else if (dashboardInfo.value.id) {
    const updateParams = {
      opt: 'updateLeaf',
      id: dashboardInfo.value.id,
      name: dashboardInfo.value.name,
      pid: 'root',
    }
    saveDashboardResource(updateParams, function () {
      ElMessage({
        type: 'success',
        message: t('common.save_success'),
      })
    })
  }
}

const props = defineProps({
  baseParams: {
    type: Object,
    required: false,
    default: null,
  },
})

const groupOptFinish = (result: any) => {
  let url = window.location.href
  url = url.replace(/(#\/[^?]*)(?:\?[^#]*)?/, `$1?resourceId=${result.resourceId}`)
  window.history.replaceState({ path: url }, '', url)
}

const chartSelectionFinish = () => {}

const editCanvasName = () => {
  nameEdit.value = true
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  inputName.value = dashboardInfo.value.name
  nextTick(() => {
    // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
    nameInput.value?.focus()
  })
}
const handleEnterEditCanvasName = (event: Event) => {
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  event.target?.blur()
}
const closeEditCanvasName = () => {
  nameEdit.value = false
  if (!inputName.value || !inputName.value.trim()) {
    ElMessage.warning(t('dashboard.length_1_64_characters'))
    return
  }
  if (inputName.value.trim() === dashboardInfo.value.name) {
    return
  }
  if (inputName.value.trim().length > 64 || inputName.value.trim().length < 1) {
    ElMessage.warning(t('dashboard.length_1_64_characters'))
    editCanvasName()
    return
  }
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  dashboardInfo.value.name = inputName.value
  inputName.value = ''
}

const undo = () => {
  if (snapshotIndex.value > 0) {
    snapshotStore.undo()
  }
}

const redo = () => {
  if (snapshotIndex.value !== snapshotStore.snapshotData.length - 1) {
    snapshotStore.redo()
  }
}

const backToMain = () => {
  let url = '#/dashboard/index'
  if (dashboardInfo.value.id) {
    url = url + '?resourceId=' + dashboardInfo.value.id
  }
  if (history.state.back) {
    history.back()
  } else {
    window.open(url, '_self')
  }
}

const addChatChart = (views: any) => {
  // ONE array emit: the editor's handler expects an array and threw on the
  // second, per-chart object emit (charts were added twice).
  emits('addComponents', 'SQView', views)
  ElMessage({
    type: 'success',
    message: t('dashboard.add_success'),
  })
}

const previewInner = () => {
  if (fullScreeRef.value) {
    // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
    fullScreeRef.value.toggleFullscreen()
  }
}
</script>

<template>
  <div class="toolbar-main" :class="{ 'toolbar-main-hidden': fullscreenFlag }">
    <el-icon class="custom-el-icon back-icon" @click="backToMain()">
      <Icon name="icon_left_outlined">
        <icon_arrow_left_outlined class="toolbar-hover-icon toolbar-icon" />
      </Icon>
    </el-icon>
    <div class="left-area">
      <span id="canvas-name" class="name-area" @dblclick="editCanvasName">
        {{ dashboardInfo.name }}
      </span>
      <div class="opt-area">
        <el-tooltip effect="dark" :content="t('dashboard.undo')" placement="bottom">
          <el-icon
            class="toolbar-hover-icon"
            :class="{ 'toolbar-icon-disabled': snapshotIndex < 1 }"
            :disabled="snapshotIndex < 1"
            @click="undo()"
          >
            <Icon name="icon_undo_outlined">
              <icon_undo_outlined class="svg-icon" />
            </Icon>
          </el-icon>
        </el-tooltip>

        <el-tooltip effect="dark" :content="t('dashboard.reduction')" placement="bottom">
          <el-icon
            class="toolbar-hover-icon opt-icon-redo"
            :class="{
              'toolbar-icon-disabled': snapshotIndex === snapshotStore.snapshotData.length - 1,
            }"
            @click="redo()"
          >
            <Icon name="icon_redo_outlined">
              <icon_redo_outlined class="svg-icon" />
            </Icon>
          </el-icon>
        </el-tooltip>
      </div>
    </div>
    <div class="core-toolbar">
      <component-button-label
        :icon-name="dvView"
        :title="t('dashboard.add_view')"
        themes="light"
        is-label
        @custom-click="openViewDialog"
      ></component-button-label>
      <component-button-label
        :icon-name="icon_sql_outlined"
        :title="t('dashboard.sql_view')"
        :tips="t('dashboard.sql_view_tip')"
        themes="light"
        is-label
        show-split-line
        @custom-click="() => emits('addSqlView')"
      ></component-button-label>
      <component-button-label
        :icon-name="dvText"
        :title="t('dashboard.text')"
        themes="light"
        is-label
        @custom-click="() => emits('addComponents', 'SQText')"
      ></component-button-label>
      <component-button-label
        :icon-name="dvTab"
        title="Tab"
        themes="light"
        is-label
        @custom-click="() => emits('addComponents', 'SQTab')"
      >
      </component-button-label>
    </div>
    <div class="right-toolbar">
      <el-button secondary class="filter-button" @click="openFilterDialog">
        <template #icon>
          <icon name="icon_filter_outlined">
            <icon_filter_outlined class="svg-icon" />
          </icon>
        </template>
        {{ t('dashboard.filter_manage') }}
        <span v-if="filters.length" class="filter-count">{{ filters.length }}</span>
      </el-button>
      <el-dropdown
        class="theme-dropdown"
        trigger="click"
        popper-class="theme-dropdown-popper"
        @visible-change="(v: boolean) => v && openThemeMenu()"
        @command="(row: StyleThemeRow) => applyTheme(row)"
      >
        <el-button secondary>
          {{ t('dashboard.apply_theme') }}
        </el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <div v-if="!themes.length" class="theme-dropdown-empty">
              {{ t('dashboard.no_themes') }}
            </div>
            <el-dropdown-item v-for="row in themes" :key="row.id" :command="row">
              <span class="theme-dropdown-swatches">
                <i
                  v-for="(c, i) in [row.theme.colors.background, ...row.theme.colors.data].slice(
                    0,
                    4
                  )"
                  :key="i"
                  :style="{ background: c }"
                />
              </span>
              {{ row.name }}
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <el-button secondary @click="previewInner">
        <template #icon>
          <icon name="icon_pc_outlined">
            <icon_pc_outlined class="svg-icon" />
          </icon>
        </template>
        {{ t('dashboard.preview') }}
      </el-button>
      <el-button
        style="float: right; margin-right: 12px"
        type="primary"
        @click="saveCanvasWithCheck()"
      >
        {{ t('common.save') }}
      </el-button>
    </div>
    <Teleport v-if="nameEdit" :to="'#canvas-name'">
      <input
        ref="nameInput"
        v-model="inputName"
        @keydown.enter="handleEnterEditCanvasName"
        @change="onDvNameChange"
        @blur="closeEditCanvasName"
      />
    </Teleport>
    <ResourceGroupOpt ref="resourceGroupOptRef" @finish="groupOptFinish"></ResourceGroupOpt>
    <FilterManageDialog
      ref="filterDialogRef"
      v-model="filters"
      @change="onFiltersChange"
    ></FilterManageDialog>
    <ChatChartSelection
      ref="chatChartSelectionRef"
      @add-chat-chart="addChatChart"
      @finish="chartSelectionFinish"
    ></ChatChartSelection>
    <SQFullscreen ref="fullScreeRef" show-position="edit"></SQFullscreen>
  </div>
</template>

<style scoped lang="less">
.toolbar-main-hidden {
  display: none !important;
}
.toolbar-main {
  width: 100%;
  height: 56px;
  display: flex;
  align-items: center;
  background: #fff;
  padding-left: 24px;
  border-bottom: 1px solid rgba(31, 35, 41, 0.15);

  .left-area {
    margin-left: 12px;
    width: 300px;
    display: flex;
    flex-direction: column;

    .name-area {
      position: relative;
      line-height: 24px;
      height: 24px;
      font-size: 16px;
      width: 300px;
      font-weight: 500;
      overflow: hidden;
      cursor: pointer;
      color: #1f2329;

      input {
        position: absolute;
        left: 0;
        width: 100%;
        background-color: #f5f6f7;
        outline: none;
        font-size: 16px;
        border: 1px solid var(--ed-color-primary);
        border-radius: 6px;
        padding-left: 4px;
        height: 100%;
      }
    }

    .opt-area {
      width: 300px;
      text-align: left;
      color: #a6a6a6;
      display: none;

      .opt-icon-redo {
        margin-left: 12px;
      }
    }
  }

  .core-toolbar {
    display: flex;
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
  }

  .right-toolbar {
    display: flex;
    position: absolute;
    right: 12px;
    align-items: center;
    gap: 8px;

    .theme-dropdown {
      margin-right: 8px;
    }
  }
}

.filter-count {
  margin-left: 4px;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 18px;
  background: var(--ed-color-primary-1a, rgba(28, 186, 144, 0.1));
  color: var(--ed-color-primary, rgba(28, 186, 144, 1));
}

.theme-dropdown-popper {
  .theme-dropdown-empty {
    padding: 8px 16px;
    max-width: 260px;
    font-size: 12px;
    line-height: 18px;
    color: #8f959e;
  }
  .el-dropdown-item {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .theme-dropdown-swatches {
    display: inline-flex;
    i {
      width: 14px;
      height: 14px;
      border-radius: 3px;
      margin-right: 3px;
      border: 1px solid rgba(31, 35, 41, 0.12);
    }
  }
}

.toolbar-icon {
  width: 20px;
  height: 20px;
  color: #fff;
}

.back-icon {
  width: 20px;
  height: 20px;
}

.toolbar-hover-icon {
  cursor: pointer;
  font-size: 18px !important;
  width: 26px !important;
  height: 26px !important;
  color: rgba(255, 255, 255, 1);
  border-radius: 6px;

  &:hover {
    background: rgba(235, 235, 235, 0.1);
  }

  &:active {
    background: transparent;
  }
}
</style>

<script setup lang="ts">
import { onMounted, ref, computed, reactive, nextTick } from 'vue'
import Toolbar from '@/views/dashboard/editor/Toolbar.vue'
import DashboardEditor from '@/views/dashboard/editor/DashboardEditor.vue'
import ViewSqlEditor from '@/views/dashboard/editor/ViewSqlEditor.vue'
import FilterBar from '@/views/dashboard/common/FilterBar.vue'
import { findNewComponentFromList } from '@/views/dashboard/components/component-list.ts'
import { guid } from '@/utils/canvas.ts'
import cloneDeep from 'lodash/cloneDeep'
import { storeToRefs } from 'pinia'
import { dashboardStoreWithOut } from '@/stores/dashboard/dashboard.ts'
import router from '@/router'
import { initCanvasData } from '@/views/dashboard/utils/canvasUtils.ts'
import { useI18n } from 'vue-i18n'
import { dashboardApi } from '@/api/dashboard'
import {
  mergeViewResults,
  type DashboardEnumOption,
  type DashboardFilter,
  type ParamValues,
} from '@/utils/dashboard-filters'
import { useEmitt } from '@/utils/useEmitt'

const { t } = useI18n()
const dashboardStore = dashboardStoreWithOut()
const {
  componentData,
  canvasViewInfo,
  fullscreenFlag,
  baseMatrixCount,
  filters,
  filterValues,
  dashboardInfo,
} = storeToRefs(dashboardStore)

const dataInitState = ref(true)
const state = reactive({
  routerPid: null,
  resourceId: null,
  opt: null,
})

const dashboardEditorInnerRef = ref(null)
const sqlEditorRef = ref<{ open: (id: string | number) => void } | null>(null)

// --- SQL views + filters -----------------------------------------------------

/** ComponentBar → CanvasCore → here: open the SQL editor of one view. */
useEmitt({
  name: 'editor-edit-sql',
  callback: (id: string | number) => sqlEditorRef.value?.open(id),
})

const filterLoading = ref(false)

/** A filter commit re-runs the saved dashboard's views with the values and
 *  repaints them; the server's resolved values become the bar's model. An
 *  unsaved dashboard has nothing to query — the values are just kept. */
const applyFilters = async (values: ParamValues) => {
  dashboardStore.setFilterValues(values)
  if (!dashboardInfo.value.id) return
  filterLoading.value = true
  try {
    const res = await dashboardApi.query_views({
      id: dashboardInfo.value.id,
      params: values,
    })
    mergeViewResults(canvasViewInfo.value as Record<string, unknown>, res.views)
    dashboardStore.setFilterValues(res.params)
  } catch {
    // the request client already showed the server's message; the previous
    // data stays on screen
  } finally {
    filterLoading.value = false
  }
}

const loadFilterOptions = async (f: DashboardFilter): Promise<DashboardEnumOption[]> =>
  dashboardInfo.value.id
    ? dashboardApi.filter_options({ id: dashboardInfo.value.id, name: f.name })
    : []
const addComponents = (componentType: string, views?: any) => {
  const component = cloneDeep(findNewComponentFromList(componentType))
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  component.x = findPositionX(component.sizeX)
  if (views) {
    views.forEach((view: any, index: number) => {
      const target = cloneDeep(view)
      delete target.chart.sourceType
      if (index > 0) {
        // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
        component.x = ((component.x + component?.sizeX - 1) % baseMatrixCount.value.x) + 1
      }
      addComponent(component, target)
    })
  } else {
    addComponent(component)
  }
}
const addComponent = (componentSource: any, viewInfo?: any) => {
  const component = cloneDeep(componentSource)
  if (component && dashboardEditorInnerRef.value) {
    component.id = guid()
    // add view
    if (component?.component === 'SQView' && !!viewInfo) {
      viewInfo['sourceId'] = viewInfo['id']
      viewInfo['id'] = component.id
      dashboardStore.addCanvasViewInfo(viewInfo)
    } else if (component.component === 'SQTab') {
      const subTabName = guid('tab')
      component.propValue[0].name = subTabName
      component.propValue[0].title = t('dashboard.new_tab')
      component.activeTabName = subTabName
    }
    component.y = maxYComponentCount() + 2
    // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
    dashboardEditorInnerRef.value.addItemToBox(component)
  }
  return component?.id as string | undefined
}

/** "SQL 视图": a blank view whose SQL the author writes — the editor opens
 *  at once; the stub view info is what the view renders until it is saved. */
const addSqlView = () => {
  const component = cloneDeep(findNewComponentFromList('SQView'))
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  component.x = findPositionX(component.sizeX)
  const id = addComponent(component, {
    id: '',
    sourceId: '',
    datasource: null,
    sql: '',
    data: { data: [] },
    chart: {
      type: 'table',
      sourceType: 'table',
      title: t('dashboard.new_view'),
      columns: [],
      xAxis: [],
      yAxis: [],
      series: [],
    },
    status: 'success',
    message: '',
  })
  if (id) nextTick(() => sqlEditorRef.value?.open(id))
}

const maxYComponentCount = () => {
  if (componentData.value.length === 0) {
    return 1
  } else {
    return componentData.value
      .filter((item) => item['y'])
      .map((item) => item['y'] + item['sizeY']) // Calculate the y+sizeY of each element
      .reduce((max, current) => Math.max(max, current), 0)
  }
}

onMounted(() => {
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  state.opt = router.currentRoute.value.query.opt
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  state.resourceId = router.currentRoute.value.query.resourceId
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  state.routerPid = router.currentRoute.value.query.pid
  if (state.opt === 'create') {
    dashboardStore.updateDashboardInfo({
      dataState: 'prepare',
      name: t('dashboard.new_dashboard'),
      pid: state.routerPid,
    })
  } else if (state.resourceId) {
    dataInitState.value = false
    initCanvasData({ id: state.resourceId }, function () {
      dataInitState.value = true
    })
  }
})

const baseParams = computed(() => {
  return {
    opt: state.opt,
    resourceId: state.resourceId,
    pid: state.routerPid,
  }
})
const findPositionX = (width: number) => {
  // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
  return dashboardEditorInnerRef.value.findPositionX(width)
}
</script>

<template>
  <div class="editor-content" :class="{ 'editor-content-fullscreen': fullscreenFlag }">
    <div class="editor-main">
      <Toolbar
        :base-params="baseParams"
        :find-position-x="findPositionX"
        @add-components="addComponents"
        @add-sql-view="addSqlView"
      ></Toolbar>
      <FilterBar
        v-if="filters.length"
        :filters="filters"
        :model-value="filterValues"
        :loading="filterLoading"
        :load-options="loadFilterOptions"
        @update:model-value="(v: ParamValues) => dashboardStore.setFilterValues(v)"
        @change="applyFilters"
      />
      <div class="editor-canvas">
        <DashboardEditor
          v-if="dataInitState"
          ref="dashboardEditorInnerRef"
          :canvas-component-data="componentData"
          :canvas-view-info="canvasViewInfo"
        >
        </DashboardEditor>
      </div>
      <ViewSqlEditor ref="sqlEditorRef" />
    </div>
  </div>
</template>

<style scoped lang="less">
.editor-content {
  width: 100vw;
  height: 100vh;
  background: #fff;
  overflow: hidden;
}

.editor-content-fullscreen {
  padding: 0 !important;
}
.editor-main {
  position: relative;
  background: #f5f6f7;
  overflow: hidden;
  width: 100%;
  height: 100%;
  // toolbar + (filter bar) + canvas as a column: the canvas gets exactly the
  // remaining height instead of a clipped 100%
  display: flex;
  flex-direction: column;
}

.editor-canvas {
  flex: 1;
  min-height: 0;
  position: relative;
}
</style>

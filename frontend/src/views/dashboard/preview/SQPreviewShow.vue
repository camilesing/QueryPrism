<script setup lang="ts">
import icon_add_outlined from '@/assets/svg/icon_add_outlined.svg'
import { reactive, ref, toRefs, onBeforeMount, computed } from 'vue'
import { load_resource_prepare } from '@/views/dashboard/utils/canvasUtils'
import { Icon } from '@/components/icon-custom'
import ResourceTree from '@/views/dashboard/common/ResourceTree.vue'
import SQPreview from '@/views/dashboard/preview/SQPreview.vue'
import SQPreviewHead from '@/views/dashboard/preview/SQPreviewHead.vue'
import EmptyBackground from '@/views/dashboard/common/EmptyBackground.vue'
import EmptyBackgroundSvg from '@/views/dashboard/common/EmptyBackgroundSvg.vue'
import { dashboardStoreWithOut } from '@/stores/dashboard/dashboard.ts'
import { useI18n } from 'vue-i18n'
import FilterBar from '@/views/dashboard/common/FilterBar.vue'
import { dashboardApi } from '@/api/dashboard'
import {
  mergeViewResults,
  type DashboardEnumOption,
  type DashboardFilter,
  type ParamValues,
} from '@/utils/dashboard-filters'
const { t } = useI18n()
const dashboardStore = dashboardStoreWithOut()
const slideShow = ref(true)
const dataInitState = ref(true)
const filterLoading = ref(false)
const state = reactive({
  canvasDataPreview: [],
  canvasStylePreview: {},
  canvasViewInfoPreview: {},
  dashboardInfo: {} as { id?: number } & Record<string, unknown>,
  // the dashboard's filter definitions + the values its charts were loaded with
  filtersPreview: [] as DashboardFilter[],
  filterValues: {} as ParamValues,
})

const props = defineProps({
  showPosition: {
    required: false,
    type: String,
    default: 'preview',
  },
  noClose: {
    required: false,
    type: Boolean,
    default: false,
  },
})

const { showPosition } = toRefs(props)

const resourceTreeRef = ref()

const hasTreeData = computed(() => {
  return resourceTreeRef.value?.hasData
})
const mounted = computed(() => {
  return resourceTreeRef.value?.mounted
})
function createNew() {
  resourceTreeRef.value?.createNewObject()
}

const stateInit = () => {
  state.canvasDataPreview = []
  state.canvasStylePreview = {}
  state.canvasViewInfoPreview = {}
  state.dashboardInfo = {}
  state.filtersPreview = []
  state.filterValues = {}
}
const loadCanvasData = (params: any) => {
  dataInitState.value = false
  load_resource_prepare(
    { id: params.id },
    function ({
      dashboardInfo,
      canvasDataResult,
      canvasStyleResult,
      canvasViewInfoPreview,
      filters,
      resolvedParams,
    }) {
      state.canvasDataPreview = canvasDataResult
      state.canvasStylePreview = canvasStyleResult
      state.canvasViewInfoPreview = canvasViewInfoPreview
      state.dashboardInfo = dashboardInfo
      state.filtersPreview = filters ?? []
      state.filterValues = { ...(resolvedParams ?? {}) }
      dataInitState.value = true
    }
  )
}

/** A filter commit: re-query the dashboard's views with the values and
 *  repaint them; the server's resolved values become the bar's model. */
const applyFilters = async (values: ParamValues) => {
  state.filterValues = values
  const id = state.dashboardInfo?.id
  if (!id) return
  filterLoading.value = true
  try {
    const res = await dashboardApi.query_views({ id, params: values })
    mergeViewResults(state.canvasViewInfoPreview as Record<string, unknown>, res.views)
    state.filterValues = res.params
  } catch {
    // the request client already showed the server's message
  } finally {
    filterLoading.value = false
  }
}

const loadFilterOptions = async (f: DashboardFilter): Promise<DashboardEnumOption[]> => {
  const id = state.dashboardInfo?.id
  return id ? dashboardApi.filter_options({ id, name: f.name }) : []
}
const getPreviewStateInfo = () => {
  return state
}

const reload = (params: any) => {
  loadCanvasData(params)
}

const resourceNodeClick = (prams: any) => {
  loadCanvasData(prams)
}

const previewShowFlag = computed(() => !!state.dashboardInfo?.name)

onBeforeMount(() => {
  if (showPosition.value === 'preview') {
    dashboardStore.canvasDataInit()
  }
})
const sideTreeStatus = ref(true)
defineExpose({
  getPreviewStateInfo,
})
</script>

<template>
  <div class="dv-preview dv-teleport-query no-padding">
    <el-aside
      ref="node"
      class="resource-area"
      :class="{ 'close-side': !slideShow, retract: !sideTreeStatus }"
    >
      <resource-tree
        v-show="slideShow"
        ref="resourceTreeRef"
        :cur-canvas-type="'dashboard'"
        :show-position="showPosition"
        @node-click="resourceNodeClick"
        @delete-cur-resource="stateInit"
      />
    </el-aside>
    <el-container
      v-loading="!dataInitState"
      class="preview-area"
      :class="{ 'no-data': !state.dashboardInfo }"
    >
      <template v-if="previewShowFlag">
        <SQPreviewHead :dashboard-info="state.dashboardInfo" @reload="reload" />
        <FilterBar
          v-if="state.filtersPreview.length"
          :filters="state.filtersPreview"
          :model-value="state.filterValues"
          :loading="filterLoading"
          :load-options="loadFilterOptions"
          @update:model-value="(v: ParamValues) => (state.filterValues = v)"
          @change="applyFilters"
        />
        <div id="sq-preview-content" class="content">
          <SQPreview
            v-if="state.canvasStylePreview && dataInitState"
            :dashboard-info="state.dashboardInfo"
            :component-data="state.canvasDataPreview"
            :canvas-style-data="state.canvasStylePreview"
            :canvas-view-info="state.canvasViewInfoPreview"
            :show-position="showPosition"
          ></SQPreview>
        </div>
      </template>
      <template v-else-if="hasTreeData && mounted">
        <EmptyBackgroundSvg :description="t('dashboard.select_dashboard_tips')" />
      </template>
      <template v-else-if="mounted">
        <EmptyBackground :description="t('dashboard.no_dashboard_info')" img-type="none">
          <el-button type="primary" @click="createNew">
            <template #icon>
              <Icon name="icon_add_outlined">
                <icon_add_outlined class="svg-icon" />
              </Icon>
            </template>
            {{ t('dashboard.new_dashboard') }}
          </el-button>
        </EmptyBackground>
      </template>
    </el-container>
  </div>
</template>

<style lang="less">
.dv-preview {
  width: 100%;
  height: 100%;
  overflow: hidden;
  display: flex;
  background: #ffffff;
  position: relative;
  border-radius: 12px;

  .resource-area {
    --ed-aside-width: 260px;

    position: relative;
    height: 100%;
    padding: 0;

    box-shadow: 0 0 3px #d7d7d7;
    z-index: 1;

    overflow: visible;

    &.retract {
      display: none;
    }
  }

  .preview-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow-x: hidden;
    overflow-y: auto;
    position: relative;
    //transition: 0.5s;

    &.no-data {
      background-color: rgba(245, 246, 247, 1);
    }

    .content {
      position: relative;
      display: flex;
      width: 100%;
      // the remaining height under the head (+ filter bar), not 100% of the area
      flex: 1;
      min-height: 0;
      overflow-x: hidden;
      overflow-y: auto;
      align-items: center;
    }
  }
}

.close-side {
  width: 0 !important;
  padding: 0 !important;
}

.flexible-button-area {
  position: absolute;
  height: 60px;
  width: 16px;
  left: 0;
  top: calc(50% - 30px);
  background-color: #ffffff;
  border-radius: 0 4px 4px 0;
  cursor: pointer;
  z-index: 10;
  display: flex;
  align-items: center;
  border-top: 1px solid #d7d7d7;
  border-right: 1px solid #d7d7d7;
  border-bottom: 1px solid #d7d7d7;
}
</style>

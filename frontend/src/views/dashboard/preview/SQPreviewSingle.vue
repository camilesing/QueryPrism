<script setup lang="ts">
import SQPreview from '@/views/dashboard/preview/SQPreview.vue'
import FilterBar from '@/views/dashboard/common/FilterBar.vue'
import { load_resource_prepare } from '@/views/dashboard/utils/canvasUtils.ts'
import { useDashboardFilters } from '@/views/dashboard/common/use-dashboard-filters'
import type { ParamValues } from '@/utils/dashboard-filters'
import { onMounted, reactive, ref } from 'vue'
import router from '@/router'

const dataInitState = ref(true)
const downloadStatus = ref(false)
const state = reactive({
  resourceId: null as string | null,
  canvasDataPreview: [],
  canvasStylePreview: {},
  canvasViewInfoPreview: {},
  dashboardInfo: {} as { id?: number } & Record<string, unknown>,
})
// The fullscreen page gets the same filter bar as the sidebar preview
// (DASHF-PREVIEW: it only rendered the canvas, so a dashboard with filters
// could not be filtered from here).
const {
  filters: filterDefs,
  values: filterValues,
  loading: filterLoading,
  set: setFilters,
  apply: applyFilters,
  loadOptions: loadFilterOptions,
} = useDashboardFilters({
  dashboardId: () => state.dashboardInfo?.id,
  viewInfo: () => state.canvasViewInfoPreview as Record<string, unknown>,
})

onMounted(() => {
  state.resourceId = (router.currentRoute.value.query.resourceId as string) ?? null
  if (state.resourceId) {
    loadCanvasData({ id: state.resourceId })
  }
})

const loadCanvasData = (params: { id: string }) => {
  dataInitState.value = false
  load_resource_prepare({ id: params.id }, (loaded) => {
    state.canvasDataPreview = loaded.canvasDataResult
    state.canvasStylePreview = loaded.canvasStyleResult
    state.canvasViewInfoPreview = loaded.canvasViewInfoPreview
    state.dashboardInfo = loaded.dashboardInfo
    setFilters(loaded.filters, loaded.resolvedParams)
    dataInitState.value = true
  })
}
</script>

<template>
  <div class="single">
    <FilterBar
      v-if="filterDefs.length"
      :filters="filterDefs"
      :model-value="filterValues"
      :loading="filterLoading"
      :load-options="loadFilterOptions"
      @update:model-value="(v: ParamValues) => (filterValues = v)"
      @change="applyFilters"
    />
    <div id="sq-preview-content" class="content">
      <SQPreview
        v-if="state.canvasStylePreview && dataInitState"
        :dashboard-info="state.dashboardInfo"
        :component-data="state.canvasDataPreview"
        :canvas-style-data="state.canvasStylePreview"
        :canvas-view-info="state.canvasViewInfoPreview"
        :download-status="downloadStatus"
      ></SQPreview>
    </div>
  </div>
</template>

<style scoped lang="less">
.single {
  width: 100%;
  height: 100vh;
  display: flex;
  flex-direction: column;
}
.content {
  position: relative;
  display: flex;
  width: 100%;
  // the height left under the filter bar, not the whole viewport
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  align-items: center;
}
</style>

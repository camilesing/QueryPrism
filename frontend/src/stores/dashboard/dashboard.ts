import { defineStore } from 'pinia'
import { store } from '@/stores'
import type { DashboardFilter, ParamValues } from '@/utils/dashboard-filters'

export const dashboardStore = defineStore('dashboard', {
  state: () => {
    return {
      tabCollisionActiveId: null,
      tabMoveInActiveId: null,
      curComponent: null,
      curComponentId: null,
      canvasStyleData: {},
      componentData: [],
      canvasViewInfo: {},
      // dashboard-level filters (saved with the canvas) and the values the
      // filter bar currently holds (transient: what the charts were loaded with)
      filters: [] as DashboardFilter[],
      filterValues: {} as ParamValues,
      fullscreenFlag: false,
      dataPrepareState: false,
      baseMatrixCount: {
        x: 72,
        y: 36,
      },
      dashboardInfo: {
        id: null,
        name: null,
        pid: null,
        workspaceId: null,
        status: null,
        dataState: null,
        createName: null,
        updateName: null,
        createTime: null,
        updateTime: null,
        contentId: null,
        type: null,
      },
    }
  },
  getters: {
    getCurComponent(): any {
      return this.curComponent
    },
  },
  actions: {
    setFullscreenFlag(val: boolean) {
      this.fullscreenFlag = val
    },
    setCurComponent: function (value: any) {
      if (!value && this.curComponent) {
        // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
        this.curComponent.editing = false
      }
      this.curComponent = value
      this.curComponentId = value && value.id ? value.id : null
    },
    setDashboardInfo(value: any) {
      this.dashboardInfo = value
    },
    setComponentData(value: any) {
      this.componentData = value
    },
    setCanvasStyleData(value: any) {
      this.canvasStyleData = value
    },
    setTabCollisionActiveId(tabId: any) {
      this.tabCollisionActiveId = tabId
    },
    setTabMoveInActiveId(tabId: any) {
      this.tabMoveInActiveId = tabId
    },
    updateDashboardInfo(params: any) {
      Object.keys(params).forEach((key: string) => {
        if (params[key]) {
          // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
          this.dashboardInfo[key] = params[key]
        }
      })
    },
    setCanvasViewInfo(params: any) {
      this.canvasViewInfo = params
    },
    setFilters(filters: DashboardFilter[]) {
      this.filters = Array.isArray(filters) ? filters : []
    },
    setFilterValues(values: ParamValues) {
      this.filterValues = values && typeof values === 'object' ? values : {}
    },
    addCanvasViewInfo(params: any) {
      // @ts-expect-error eslint-disable-next-line @typescript-eslint/ban-ts-comment
      this.canvasViewInfo[params.id] = params
    },
    canvasDataInit() {
      this.curComponent = null
      this.curComponentId = null
      this.canvasStyleData = {}
      this.componentData = []
      this.canvasViewInfo = {}
      this.filters = []
      this.filterValues = {}
      this.dashboardInfo = {
        id: null,
        name: null,
        pid: null,
        workspaceId: null,
        status: null,
        dataState: null,
        createName: null,
        updateName: null,
        createTime: null,
        updateTime: null,
        contentId: null,
        type: null,
      }
    },
  },
})

export const dashboardStoreWithOut = () => {
  return dashboardStore(store)
}

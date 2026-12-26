<script lang="ts" setup>
import { computed, onMounted, onBeforeUnmount, ref, nextTick } from 'vue'
import { datasourceApi } from '@/api/datasource'
import { useI18n } from 'vue-i18n'
import { Graph, Cell, Shape } from '@antv/x6'
import type { AnyColumn } from 'element-plus-secondary/es/components/table-v2/src/common.mjs'
import { debounce } from 'lodash-es'

const LINE_HEIGHT = 36
const NODE_WIDTH = 180

const props = withDefaults(
  defineProps<{
    id: number
    dragging: boolean
  }>(),
  {
    id: 0,
    dragging: false,
  }
)

const emits = defineEmits(['getTableName'])

const { t } = useI18n()
const loading = ref(false)
const tooltipY = ref('-999px')
const tooltipX = ref('-999px')
const tooltipContent = ref('')
const nodeIds = ref<any[]>([])
/** Relation-graph version history (MetaDataImprove M3): append-only snapshots
 *  written by the backend on every save. */
const versionDrawer = ref(false)
const versionRows = ref<any[]>([])
const versionLoading = ref(false)
const expandedVersion = ref<number | null>(null)
/** Pagination: every save appends a FULL graph snapshot, so the drawer loads
 *  one page at a time instead of the unbounded history. */
const versionPage = ref(1)
const versionPageSize = ref(20)
const versionTotal = ref(0)
/** Newest saved version (the graph the runtime reads), from page 1. */
const latestVersion = ref(0)
const currentVersion = computed(() => latestVersion.value)
/** One FK edge in a compare result (already normalized by the backend). */
interface RelationEdge {
  fromTable: string
  fromField: string
  toTable: string
  toField: string
}
interface RelationCompareResult {
  fromVersion: number
  toVersion: number
  added: RelationEdge[]
  removed: RelationEdge[]
}
const compareVisible = ref(false)
const compareLoading = ref(false)
const compareFrom = ref(0)
const compareResult = ref<RelationCompareResult | null>(null)
const restoring = ref(false)

const loadVersions = async (page = 1) => {
  versionLoading.value = true
  try {
    const res: any = await datasourceApi.relationVersions(props.id, page, versionPageSize.value)
    versionRows.value = res?.data ?? []
    versionPage.value = res?.current_page ?? page
    versionPageSize.value = res?.page_size ?? versionPageSize.value
    versionTotal.value = res?.total_count ?? versionRows.value.length
    if (versionPage.value === 1) {
      latestVersion.value = versionRows.value[0]?.version ?? 0
    }
  } finally {
    versionLoading.value = false
  }
}

const openVersions = async () => {
  versionDrawer.value = true
  await loadVersions(1)
}

const fmtVersionTime = (value?: string) => (value ? new Date(value).toLocaleString() : '')

/** Semantic diff of a saved version against the current graph. Positions are
 *  ignored by the backend — only FK edges are compared. */
const compareWithCurrent = async (version: number) => {
  compareFrom.value = version
  compareResult.value = null
  compareVisible.value = true
  compareLoading.value = true
  try {
    compareResult.value = await datasourceApi.relationCompare(props.id, version)
  } catch {
    // The request layer already surfaced the failure.
  } finally {
    compareLoading.value = false
  }
}

const edgeLabel = (edge: RelationEdge) =>
  `${edge.fromTable}.${edge.fromField} → ${edge.toTable}.${edge.toField}`

/** Restore appends a new version (history is preserved) — confirm first, then
 *  refresh both the drawer and the canvas. */
const restoreVersion = async (version: number) => {
  try {
    await ElMessageBox.confirm(
      t('ds.relation.restore_confirm', { version }),
      t('ds.relation.restore'),
      {
        type: 'warning',
        confirmButtonText: t('common.confirm'),
        cancelButtonText: t('common.cancel'),
      }
    )
  } catch {
    return
  }
  restoring.value = true
  try {
    await datasourceApi.relationRestore(props.id, version)
    ElMessage.success(t('ds.relation.restore_success'))
    await openVersions()
    reloadGraph()
  } catch {
    // The request layer already surfaced the failure.
  } finally {
    restoring.value = false
  }
}

const cells = ref<Cell[]>([])
const edgeOPtion = {
  tools: [
    {
      name: 'button-remove', // 工具名称
      args: { x: 20, y: 20 }, // 工具对应的参数
    },
  ],
  attrs: {
    line: {
      stroke: '#DEE0E3',
      strokeWidth: 2,
    },
  },
}
let graph: any

const resetTooltip = () => {
  tooltipY.value = '-1000px'
  tooltipX.value = '-1000px'
  tooltipContent.value = ''
}

const initGraph = () => {
  Graph.registerPortLayout(
    'erPortPosition',
    (portsPositionArgs) => {
      return portsPositionArgs.map((_, index) => {
        return {
          position: {
            x: 0,
            y: (index + 1) * LINE_HEIGHT + 15,
          },
          angle: 0,
        }
      })
    },
    true
  )

  Graph.registerNode(
    'er-rect',
    {
      inherit: 'rect',
      markup: [
        {
          tagName: 'path',
          selector: 'top',
        },
        {
          tagName: 'rect',
          selector: 'body',
        },
        {
          tagName: 'text',
          selector: 'label',
        },
        {
          tagName: 'path',
          selector: 'div',
        },
      ],
      attrs: {
        top: {
          fill: '#BBBFC4',
          refX: 0,
          refY: 0,
          d: 'M0 5C0 2.23858 2.23858 0 5 0H175C177.761 0 180 2.23858 180 5H0Z',
        },
        rect: {
          strokeWidth: 0.5,
          stroke: '#DEE0E3',
          fill: '#F5F6F7',
          refY: 5,
        },
        div: {
          fillRule: 'evenodd',
          clipRule: 'evenodd',
          fill: '#646A73',
          refX: 12,
          refY: 21,
          fontSize: 14,
          d: 'M1.4773 1.47724C1.67618 1.27836 1.94592 1.16663 2.22719 1.16663H11.7729C12.0541 1.16663 12.3239 1.27836 12.5227 1.47724C12.7216 1.67612 12.8334 1.94586 12.8334 2.22713V11.7728C12.8334 12.0541 12.7216 12.3238 12.5227 12.5227C12.3239 12.7216 12.0541 12.8333 11.7729 12.8333H2.22719C1.64152 12.8333 1.16669 12.3585 1.16669 11.7728V2.22713C1.16669 1.94586 1.27842 1.67612 1.4773 1.47724ZM2.33335 5.83329V8.16662H4.66669V5.83329H2.33335ZM2.33335 9.33329V11.6666H4.66669V9.33329H2.33335ZM5.83335 11.6666H8.16669V9.33329H5.83335V11.6666ZM9.33335 11.6666H11.6667V9.33329H9.33335V11.6666ZM11.6667 8.16662V5.83329H9.33335V8.16662H11.6667ZM8.16669 5.83329H5.83335V8.16662H8.16669V5.83329ZM11.6667 2.33329H2.33335V4.66663H11.6667V2.33329Z',
        },
        label: {
          fill: '#1F2329',
          fontSize: 14,
        },
      },
      ports: {
        groups: {
          list: {
            markup: [
              {
                tagName: 'rect',
                selector: 'portBody',
              },
              {
                tagName: 'text',
                selector: 'portNameLabel',
              },
            ],
            attrs: {
              portBody: {
                width: NODE_WIDTH,
                height: LINE_HEIGHT,
                stroke: '#DEE0E3',
                strokeWidth: 0.5,
                fill: '#ffffff',
                magnet: true,
              },
              portNameLabel: {
                ref: 'portBody',
                refX: 12,
                refY: 9.5,
                fontSize: 14,
                textAnchor: 'left',
                textWrap: {
                  width: 150,
                  height: 24,
                  ellipsis: true,
                },
              },
            },
            position: 'erPortPosition',
          },
        },
      },
    },
    true
  )
  graph = new Graph({
    mousewheel: {
      enabled: true,
      modifiers: ['ctrl', 'meta'],
      factor: 1.05,
    },
    container: document.getElementById('container')!,
    autoResize: true,
    panning: true,
    connecting: {
      allowBlank: false,
      router: {
        name: 'er',
        args: {
          offset: 25,
          direction: 'H',
        },
      },
      validateEdge({ edge }: any) {
        const obj = edge.store.data
        if (!obj.target.port || obj.target.cell === obj.source.cell) return false
        return true
      },
      createEdge() {
        return new Shape.Edge(edgeOPtion)
      },
    },
  })

  graph.on('edge:mouseenter', ({ e }: any) => {
    Array.from(document.querySelectorAll('.x6-edge-tool')).forEach((ele: any) => {
      if (ele.dataset.cellId === e.target.parentNode.dataset.cellId) {
        ele.style.display = 'block'
      }
    })
  })

  graph.on('edge:mouseleave', ({ e }: any) => {
    Array.from(document.querySelectorAll('.x6-edge-tool')).forEach((ele: any) => {
      if (ele.dataset.cellId === e.target.parentNode.dataset.cellId) {
        ele.style.display = 'none'
      }
    })
  })

  graph.on(
    'node:port:mouseenter',
    debounce(({ e, node, port }: any) => {
      tooltipContent.value = node.port.ports.find(
        (ele: any) => +port === ele.id
      ).attrs.portNameLabel.text
      if (tooltipContent.value) {
        tooltipY.value = e.offsetY + 'px'
        tooltipX.value = e.offsetX + 'px'
      } else {
        resetTooltip()
      }
    }, 100)
  )

  graph.on(
    'cell:mouseover',
    debounce(({ e, cell }: any) => {
      if (cell.store.data.shape === 'edge') return
      tooltipY.value = e.offsetY + 'px'
      tooltipX.value = e.offsetX + 'px'
      tooltipContent.value = cell.store.data.attrs?.label?.text
    }, 100)
  )

  graph.on(
    'node:mouseleave',
    debounce(() => {
      resetTooltip()
    }, 100)
  )

  graph.on('node:mouseenter', ({ node }: any) => {
    node.addTools({
      name: 'button',
      args: {
        markup: [
          {
            tagName: 'circle',
            selector: 'button',
            attrs: {
              r: 7,
              cursor: 'pointer',
            },
          },
          {
            tagName: 'path',
            selector: 'icon',
            attrs: {
              d: 'M -3 -3 3 3 M -3 3 3 -3',
              stroke: 'white',
              'stroke-width': 2,
              cursor: 'pointer',
            },
          },
        ],
        x: 0,
        y: 0,
        offset: { x: 165, y: 28 },
        onClick({ view }: any) {
          node.removeTools()
          graph.removeNode(view.cell.id)
          nodeIds.value = nodeIds.value.filter((ele) => ele !== view.cell.id)
          resetTooltip()
          if (!nodeIds.value.length) {
            graph.dispose()
            graph = null
          }
          emits('getTableName', [...nodeIds.value])
        },
      },
    })
  })

  // 鼠标移开时删除按钮
  graph.on('node:mouseleave', ({ node }: any) => {
    node.removeTools() // 删除所有的工具
  })
}

const getTableData = () => {
  loading.value = true
  datasourceApi
    .relationGet(props.id)
    .then((data: any) => {
      if (disposed) return
      // Re-reads (restore / datasource switch) must replace the rendered graph,
      // never append the new cells on top of the old ones.
      cells.value = []
      nodeIds.value = data.filter((ele: any) => ele.shape === 'er-rect').map((ele: any) => ele.id)
      if (!data.length) {
        if (graph) {
          graph.dispose()
          graph = null
        }
        return
      }
      nextTick(() => {
        if (disposed) return
        if (!graph) {
          initGraph()
        }
        data.forEach((item: any) => {
          if (item.shape === 'edge') {
            cells.value.push(graph.createEdge({ ...item, ...edgeOPtion }))
          } else {
            cells.value.push(
              graph.createNode({
                ...item,
                position: {
                  x: Number.parseInt(item.position.x),
                  y: Number.parseInt(item.position.y),
                },
                height: LINE_HEIGHT + 15,
                width: NODE_WIDTH,
              })
            )
          }
        })
        graph.resetCells(cells.value)
        graph.zoomToFit({ padding: 100 })
        emits('getTableName', [...nodeIds.value])
      })
    })
    .finally(() => {
      loading.value = false
    })
}
/** Re-read the persisted graph after a restore (getTableData replaces cells). */
const reloadGraph = () => {
  getTableData()
}

onMounted(() => {
  getTableData()
})
/** Set on unmount: a relationGet/fieldList response that lands afterwards
 *  must not mount an orphan graph nobody disposes. */
let disposed = false
onBeforeUnmount(() => {
  disposed = true
  // Dispose releases the canvas and the document-level listeners X6 attaches;
  // dropping the reference alone leaked them on every visit of the editor.
  graph?.dispose()
  graph = null
})
const dragover = () => {
  // do
}

const addNode = (node: any, tableX: any, tableY: any) => {
  if (!graph) {
    initGraph()
  }
  const { x, y } = graph.pageToLocal(tableX, tableY)
  graph.addNode(
    graph.createNode({
      ...node,
      position: {
        x,
        y,
      },
      attrs: {
        label: {
          text: node.label,
          textAnchor: 'left',
          refX: 34,
          refY: 28,
          textWrap: {
            width: 120,
            height: 24,
            ellipsis: true,
          },
        },
      },
      height: LINE_HEIGHT + 15,
      width: NODE_WIDTH,
    })
  )
}

const clickTable = (table: any) => {
  loading.value = true
  datasourceApi
    .fieldList(table.id)
    .then((res: AnyColumn) => {
      if (disposed) return
      const node = {
        id: table.id,
        shape: 'er-rect',
        label: table.table_name,
        width: 150,
        height: 24,
        ports: res.map((ele: any) => {
          return {
            id: ele.id,
            group: 'list',
            attrs: {
              portNameLabel: {
                text: ele.field_name,
              },
              portTypeLabel: {
                text: ele.field_type,
              },
            },
          }
        }),
      }
      nodeIds.value = [...nodeIds.value, table.id]
      nextTick(() => {
        if (disposed) return
        addNode(node, table.x, table.y)
      })
      emits('getTableName', [...nodeIds.value])
    })
    .finally(() => {
      loading.value = false
    })
}

const drop = (e: any) => {
  const obj = JSON.parse(e.dataTransfer.getData('table') || '{}')
  if (!obj.id) return
  clickTable({
    ...obj,
    x: e.pageX,
    y: e.pageY,
  })
}
const save = () => {
  datasourceApi.relationSave(props.id, graph ? graph.toJSON().cells : []).then(() => {
    ElMessage({
      type: 'success',
      message: t('common.save_success'),
    })
  })
}
/** Relation suggestion (POST /table_relation/suggest/:dsId): the backend
 *  probes value containment between candidate FK/PK columns and returns the
 *  confirmed pairs with an already-localized reason string. */
interface RelationSuggestion {
  from_table: string
  from_field: string
  to_table: string
  to_field: string
  confidence: 'high' | 'medium'
  containment: number
  containment_source: 'probe' | 'sample'
  self_reference: boolean
  /** Best pick of one FK column; its siblings arrive as `competing`. */
  default: boolean
  reason_key: 'name_and_values' | 'values_only' | 'self_reference'
  reason: string
  competing?: Array<{ to_table: string; to_field: string; containment: number }>
}
interface RelationSuggestResult {
  datasource_id: number
  suggestions: RelationSuggestion[]
  probed: number
  truncated: boolean
}
const suggestDrawer = ref(false)
const suggestLoading = ref(false)
const suggestResult = ref<RelationSuggestResult | null>(null)
/** Pairs added to the canvas in this drawer session. A reactive trigger for
 *  the Add-to-canvas state (the X6 graph is not reactive); the canvas check in
 *  edgeOnCanvas covers these AND the edges loaded from the saved graph.
 *  Cleared on every new suggest run. */
const addedPairs = ref(new Set<string>())

const pairKey = (s: RelationSuggestion) =>
  `${s.from_table}.${s.from_field}->${s.to_table}.${s.to_field}`

const openSuggest = async () => {
  suggestLoading.value = true
  try {
    suggestResult.value = await datasourceApi.relationSuggest(props.id)
    addedPairs.value = new Set<string>()
    suggestDrawer.value = true
  } catch {
    // The request layer already surfaced the failure.
  } finally {
    suggestLoading.value = false
  }
}

/** One card per FK column: the `default:true` pick of that column (contract:
 *  exactly one per FK column; its `default:false` siblings surface as the
 *  card's competing tags instead of separate top-level cards). */
const groupedSuggestions = computed<RelationSuggestion[]>(() => {
  const byFk = new Map<string, RelationSuggestion>()
  for (const s of suggestResult.value?.suggestions ?? []) {
    const key = `${s.from_table}.${s.from_field}`
    const current = byFk.get(key)
    if (!current || (!current.default && s.default)) byFk.set(key, s)
  }
  return [...byFk.values()]
})

/** Resolve a suggestion's table/field NAMES to the X6 node + port ids on the
 *  canvas — the name-based equivalent of the nodeIds check, plus the port
 *  lookup. Nodes carry the table name on attrs.label.text (clickTable);
 *  ports carry the field name on portNameLabel.text and their id is the bare
 *  Field row id — exactly the port id saved edges reference in
 *  `source: { cell, port }` (the backend rebuilds `${nodeId}:${portId}` for
 *  its row-id maps). */
const resolveSuggestion = (s: RelationSuggestion) => {
  if (!graph) return null
  const findPort = (node: any, fieldName: string) =>
    node.getPorts().find((p: any) => (p.attrs?.portNameLabel?.text ?? '').trim() === fieldName)?.id
  const findNode = (tableName: string) =>
    graph.getNodes().find((node: any) => (node.attr('label/text') ?? '').trim() === tableName)
  const fromNode = findNode(s.from_table)
  const toNode = findNode(s.to_table)
  if (!fromNode || !toNode) return null
  const fromPort = findPort(fromNode, s.from_field)
  const toPort = findPort(toNode, s.to_field)
  if (!fromPort || !toPort) return null
  return { fromNode, toNode, fromPort, toPort }
}

/** Whether the canvas already carries this exact FK edge (same ports, same
 *  direction). X6 keeps `source` / `target` as `{ cell, port }` on loaded and
 *  drag-drawn edges alike, so one comparison covers both. */
const edgeOnCanvas = (s: RelationSuggestion): boolean => {
  const resolved = resolveSuggestion(s)
  if (!resolved || !graph) return false
  return graph.getEdges().some((edge: any) => {
    const source = edge.getSource()
    const target = edge.getTarget()
    return (
      source?.cell === resolved.fromNode.id &&
      source?.port === resolved.fromPort &&
      target?.cell === resolved.toNode.id &&
      target?.port === resolved.toPort
    )
  })
}

/** Why "Add to canvas" is off for this suggestion; '' when it is on. A
 *  self-reference is reported (parent_id → id is a real FK worth knowing
 *  about) but cannot be drawn: the canvas's validateEdge rejects same-node
 *  edges and normalizeTableRelation drops them on read (m-schema.builder
 *  `fromTable === toTable`), so the edge would never reach the SQL prompt.
 *  A pair already on the canvas — added from this drawer or loaded from the
 *  saved graph — is refused too: adding it again would only duplicate the
 *  cell (the read side collapses exact duplicates; the canvas and the saved
 *  snapshot keep both). */
const suggestBlockReason = (s: RelationSuggestion): string => {
  if (s.self_reference) return t('ds.relation.suggest_self_reference_no_canvas')
  if (!resolveSuggestion(s)) return t('ds.relation.suggest_need_nodes')
  if (addedPairs.value.has(pairKey(s)) || edgeOnCanvas(s)) {
    return t('ds.relation.suggest_already_added')
  }
  return ''
}

const canAddSuggestion = (s: RelationSuggestion) => suggestBlockReason(s) === ''

const addSuggestion = (s: RelationSuggestion) => {
  if (suggestBlockReason(s)) return
  const key = pairKey(s)
  const resolved = resolveSuggestion(s)
  if (!resolved) return
  // Same shape as the loaded edges (getTableData) and the drag-drawn ones:
  // no router/connector on the cell — X6 applies the graph-level connecting
  // defaults at render time, so save() persists an indistinguishable cell.
  const edge = graph.createEdge({
    shape: 'edge',
    source: { cell: resolved.fromNode.id, port: resolved.fromPort },
    target: { cell: resolved.toNode.id, port: resolved.toPort },
    ...edgeOPtion,
  })
  graph.addEdge(edge)
  addedPairs.value.add(key)
  ElMessage({ type: 'success', message: t('ds.relation.suggest_added') })
}
</script>

<template>
  <svg style="position: fixed; top: -9999px" xmlns:xlink="http://www.w3.org/1999/xlink">
    <defs>
      <filter
        id="filter-dropShadow-v0-3329848037"
        x="-1"
        y="-1"
        width="3"
        height="3"
        filterUnits="objectBoundingBox"
      >
        <feDropShadow
          stdDeviation="4"
          dx="1"
          dy="2"
          flood-color="#1F23291F"
          flood-opacity="0.65"
        ></feDropShadow>
      </filter>
    </defs>
  </svg>
  <div v-if="!nodeIds.length" v-loading="loading" class="relationship-empty">
    {{ t('training.add_it_here') }}
  </div>
  <div v-else id="container" v-loading="loading"></div>
  <div
    v-show="dragging"
    class="drag-mask"
    @dragover.prevent.stop="dragover"
    @drop.prevent.stop="drop"
  ></div>
  <div class="save-btn">
    <el-button :loading="suggestLoading" @click="openSuggest">
      {{ t('ds.relation.suggest') }}
    </el-button>
    <el-button @click="openVersions">
      {{ t('ds.relation.history') }}
    </el-button>
    <el-button type="primary" @click="save">
      {{ t('common.save') }}
    </el-button>
  </div>
  <el-drawer v-model="versionDrawer" :title="t('ds.relation.history')" size="480px">
    <div v-loading="versionLoading">
      <el-empty v-if="!versionRows.length" :description="t('ds.relation.empty')" />
      <el-timeline v-else>
        <el-timeline-item
          v-for="row in versionRows"
          :key="row.id"
          :timestamp="fmtVersionTime(row.createdAt)"
        >
          <div class="version-row">
            <span>
              {{ t('ds.relation.version', { version: row.version }) }}
              <em v-if="row.version === currentVersion" class="version-current">
                {{ t('ds.relation.current') }}
              </em>
            </span>
            <span class="version-actions">
              <el-button
                link
                type="primary"
                @click="expandedVersion = expandedVersion === row.version ? null : row.version"
              >
                {{
                  expandedVersion === row.version
                    ? t('ds.relation.hide_snapshot')
                    : t('ds.relation.snapshot')
                }}
              </el-button>
              <el-button
                link
                type="primary"
                :disabled="row.version === currentVersion"
                @click="compareWithCurrent(row.version)"
              >
                {{ t('ds.relation.compare_current') }}
              </el-button>
              <el-button
                link
                type="primary"
                :disabled="row.version === currentVersion || restoring"
                @click="restoreVersion(row.version)"
              >
                {{ t('ds.relation.restore') }}
              </el-button>
            </span>
          </div>
          <div v-if="row.changedBy != null" class="version-meta">
            {{ t('ds.relation.changed_by') }}: {{ row.changedBy }}
          </div>
          <div v-if="row.note" class="version-meta">
            {{ t('ds.relation.note') }}: {{ row.note }}
          </div>
          <pre v-if="expandedVersion === row.version" class="version-snapshot">{{
            JSON.stringify(row.snapshot, null, 2)
          }}</pre>
        </el-timeline-item>
      </el-timeline>
      <el-pagination
        v-if="versionTotal > versionPageSize"
        :current-page="versionPage"
        :page-size="versionPageSize"
        :total="versionTotal"
        layout="total, prev, pager, next"
        small
        class="version-pager"
        @current-change="loadVersions"
      />
    </div>
  </el-drawer>
  <el-drawer v-model="suggestDrawer" :title="t('ds.relation.suggest_title')" size="560px">
    <div v-if="suggestResult" class="suggest-body">
      <el-alert
        v-if="suggestResult.truncated"
        class="suggest-alert"
        type="info"
        :closable="false"
        :title="t('ds.relation.suggest_truncated', { probed: suggestResult.probed })"
      />
      <el-empty v-if="!groupedSuggestions.length" :description="t('ds.relation.suggest_empty')" />
      <div v-else class="suggest-list">
        <div v-for="s in groupedSuggestions" :key="pairKey(s)" class="suggest-card">
          <div class="suggest-line">
            <code>{{ s.from_table }}.{{ s.from_field }} → {{ s.to_table }}.{{ s.to_field }}</code>
          </div>
          <div class="suggest-meta">
            <el-tag size="small" :type="s.confidence === 'high' ? 'success' : 'warning'">
              {{ t('ds.relation.suggest_confidence_' + s.confidence) }}
            </el-tag>
            <span class="suggest-containment">
              {{ t('ds.relation.suggest_containment') }}: {{ Math.round(s.containment * 100) }}%
            </span>
            <el-tag v-if="s.self_reference" size="small" type="info">
              {{ t('ds.relation.suggest_self_reference') }}
            </el-tag>
          </div>
          <div class="suggest-reason">{{ s.reason }}</div>
          <template v-if="s.competing">
            <div v-if="s.competing.length" class="suggest-competing">
              <span class="suggest-competing-label">
                {{ t('ds.relation.suggest_competing') }}
              </span>
              <el-tag
                v-for="c in s.competing"
                :key="`${c.to_table}.${c.to_field}`"
                size="small"
                type="info"
              >
                {{ c.to_table }}.{{ c.to_field }} ({{ Math.round(c.containment * 100) }}%)
              </el-tag>
            </div>
          </template>
          <div class="suggest-actions">
            <el-tooltip
              :disabled="!suggestBlockReason(s)"
              :content="suggestBlockReason(s)"
              placement="top"
            >
              <span class="suggest-add-wrap">
                <el-button
                  size="small"
                  type="primary"
                  :disabled="!canAddSuggestion(s)"
                  @click="addSuggestion(s)"
                >
                  {{ t('ds.relation.suggest_add') }}
                </el-button>
              </span>
            </el-tooltip>
          </div>
        </div>
      </div>
    </div>
  </el-drawer>
  <el-dialog
    v-model="compareVisible"
    :title="
      t('ds.relation.compare_title', {
        from: compareFrom,
        to: compareResult?.toVersion ?? currentVersion,
      })
    "
    width="640px"
  >
    <div v-loading="compareLoading" class="compare-body">
      <template v-if="compareResult">
        <el-empty
          v-if="!compareResult.added.length && !compareResult.removed.length"
          :description="t('ds.relation.no_diff')"
        />
        <template v-else>
          <div class="compare-section">
            <div class="compare-section-title">
              {{ t('ds.relation.added') }} ({{ compareResult.added.length }})
            </div>
            <ul v-if="compareResult.added.length" class="compare-list">
              <li v-for="edge in compareResult.added" :key="edgeLabel(edge)">
                {{ edgeLabel(edge) }}
              </li>
            </ul>
            <div v-else class="compare-empty">{{ t('ds.relation.none') }}</div>
          </div>
          <div class="compare-section">
            <div class="compare-section-title">
              {{ t('ds.relation.removed') }} ({{ compareResult.removed.length }})
            </div>
            <ul v-if="compareResult.removed.length" class="compare-list">
              <li v-for="edge in compareResult.removed" :key="edgeLabel(edge)">
                {{ edgeLabel(edge) }}
              </li>
            </ul>
            <div v-else class="compare-empty">{{ t('ds.relation.none') }}</div>
          </div>
        </template>
      </template>
    </div>
  </el-dialog>
  <div class="tooltip-content" :style="{ top: tooltipY, left: tooltipX, position: 'absolute' }">
    {{ tooltipContent }}
  </div>
</template>

<style lang="less" scoped>
.tooltip-content {
  font-weight: 400;
  direction: ltr;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  outline: none;
  border-radius: 6px;
  padding: 5px 11px;
  font-size: 12px;
  line-height: 20px;
  min-width: 10px;
  overflow-wrap: break-word;
  word-break: normal;
  visibility: visible;
  color: #fff;
  background: #303133;
  border: 1px solid #303133;
  transform: translate(20px, -15px);
}
.save-btn {
  position: absolute;
  right: 16px;
  bottom: 16px;
  display: flex;
  gap: 8px;
}
.version-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.version-actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
}
.version-current {
  margin-left: 6px;
  font-size: 12px;
  font-style: normal;
  color: var(--el-color-primary);
}
.version-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.compare-body {
  min-height: 120px;
}
.compare-section {
  margin-bottom: 16px;
}
.compare-section-title {
  margin-bottom: 6px;
  font-weight: 600;
}
.compare-list {
  margin: 0;
  padding-left: 20px;
  font-size: 13px;
}
.compare-empty {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.version-snapshot {
  max-height: 320px;
  margin-top: 8px;
  padding: 8px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
  background: var(--el-fill-color-light);
  border-radius: 4px;
}
.suggest-body {
  padding: 0 4px;
}
.suggest-alert {
  margin-bottom: 12px;
}
.suggest-card {
  margin-bottom: 12px;
  padding: 12px;
  border: 1px solid #dee0e3;
  border-radius: 6px;
}
.suggest-line {
  margin-bottom: 8px;
  word-break: break-all;
  code {
    font-size: 13px;
  }
}
.suggest-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.suggest-containment {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.suggest-reason {
  margin-top: 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-secondary);
}
.suggest-competing {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.suggest-competing-label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.suggest-actions {
  margin-top: 8px;
  text-align: right;
}
.suggest-add-wrap {
  display: inline-block;
}
.drag-mask {
  width: 100%;
  height: 100%;
  position: absolute;
  left: 0;
  top: 56px;
  z-index: 10;
}
.relationship-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: 16px;
}
#container {
  font-size: 14px;
  user-select: text;
  overflow: hidden;
  outline: none;
  touch-action: none;
  box-sizing: border-box;
  position: relative;
  width: 100%;
  height: 100%;
  background-color: #f5f6f7;
  :deep(.x6-edge-tool) {
    display: none;

    circle {
      fill: var(--ed-color-primary) !important;
    }
  }

  :deep(.x6-node-tool) {
    circle {
      fill: var(--ed-color-primary) !important;
    }
  }

  :deep(.x6-node) {
    filter: url(#filter-dropShadow-v0-3329848037);
  }
}
</style>

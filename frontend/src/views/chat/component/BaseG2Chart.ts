import { BaseChart } from '@/views/chat/component/BaseChart.ts'
import { Chart } from '@antv/g2'
import { expandPalette } from '@/components/chart-style/chart-style.ts'

// 工业蓝灰 HMI 分类色板：主色工业蓝打头，青/灰蓝为中性扩展，
// 绿/琥珀/红只作数据编码，语义与状态色规则一致。
const INDUSTRIAL_CATEGORY_PALETTE = [
  '#2563EB',
  '#0891B2',
  '#64748B',
  '#16A34A',
  '#F59E0B',
  '#DC2626',
]

/** The stock axis look — what a chart without a style draws. */
const DEFAULT_AXIS = {
  lineStroke: '#CBD5E1',
  gridStroke: '#E2E8F0',
  labelFill: '#475569',
  titleFill: '#475569',
}

export abstract class BaseG2Chart extends BaseChart {
  chart: Chart

  constructor(id: string, name: string) {
    super(id, name)
    this.chart = new Chart({
      container: id,
      autoFit: true,
      padding: 'auto',
    })
  }

  /** Theme for the current style: the renderer defaults with every style
   *  override folded in. Subclasses call it first in init() — ChartComponent
   *  builds a fresh instance per render and the theme must precede options(). */
  protected applyTheme(): void {
    const s = this.style
    this.chart.theme({
      view: { viewFill: s.background ?? '#FFFFFF' },
      category10: expandPalette(s.palette) ?? INDUSTRIAL_CATEGORY_PALETTE,
      axis: {
        lineStroke: s.axis?.lineColor ?? DEFAULT_AXIS.lineStroke,
        gridStroke: s.axis?.gridColor ?? DEFAULT_AXIS.gridStroke,
        labelFill: s.axis?.labelColor ?? DEFAULT_AXIS.labelFill,
        titleFill: s.axis?.labelColor ?? DEFAULT_AXIS.titleFill,
        ...(s.axis?.labelFontSize !== undefined ? { labelFontSize: s.axis.labelFontSize } : {}),
      },
    })
  }

  // --- style-driven spec fragments shared by the concrete charts -----------

  /** {} or { padding } — keeps G2's 'auto' when the style says nothing. */
  protected paddingOption(): Record<string, unknown> {
    return this.style.padding === undefined ? {} : { padding: this.style.padding }
  }

  /** First palette color: the color of an ungrouped mark. */
  protected get primaryColor(): string | undefined {
    return this.style.palette?.[0]
  }

  /** Data labels on/off — the style's label.enabled wins over the legacy
   *  showLabel toolbar toggle. */
  protected get labelsEnabled(): boolean {
    return this.style.label?.enabled ?? this.showLabel
  }

  /** G2 label text style from label.fontSize / label.color. */
  protected labelStyle(): Record<string, unknown> {
    const label = this.style.label
    return {
      ...(label?.fontSize !== undefined ? { fontSize: label.fontSize } : {}),
      ...(label?.color ? { fill: label.color } : {}),
    }
  }

  /** Interval mark paint (bar / column): opacity + the single-series color. */
  protected barStyle(hasSeries: boolean): Record<string, unknown> {
    return {
      ...(this.style.opacity !== undefined ? { fillOpacity: this.style.opacity } : {}),
      ...(!hasSeries && this.primaryColor ? { fill: this.primaryColor } : {}),
    }
  }

  /** [positive end, negative end] corner radii of a bar: one value for both
   *  ends, as before the style layer (a negative value simply mirrors). */
  protected barRadius(): number {
    return this.style.radius ?? 4
  }

  /** Grouped bars: stacked (the stock look) or side by side. */
  protected barTransform(): Array<{ type: string }> {
    return [{ type: this.style.stacked === false ? 'dodgeX' : 'stackY' }]
  }

  /** Line paint: stroke width + the single-series color. */
  protected lineStyle(hasSeries: boolean): Record<string, unknown> {
    return {
      ...(this.style.lineWidth !== undefined ? { lineWidth: this.style.lineWidth } : {}),
      ...(!hasSeries && this.primaryColor ? { stroke: this.primaryColor } : {}),
    }
  }

  protected axisLabelFontSize(): number {
    return this.style.axis?.labelFontSize ?? 12
  }

  /** y-axis options: only the grid toggle differs from the stock config. */
  protected yAxisOption(): Record<string, unknown> {
    return this.style.axis?.gridVisible === false ? { grid: false } : {}
  }

  /** Legend of a grouped chart: undefined keeps the G2 default, false hides
   *  it, otherwise the styled position. */
  protected legendOption(
    hasSeries: boolean,
    defaultPosition = 'top'
  ): Record<string, unknown> | false | undefined {
    const legend = this.style.legend
    if (!hasSeries || !legend || (legend.enabled === undefined && legend.position === undefined)) {
      return undefined
    }
    if (legend.enabled === false) return false
    return {
      color: {
        position: legend.position ?? defaultPosition,
        layout: { justifyContent: 'center' },
      },
    }
  }

  render() {
    this.chart?.render()
  }

  destroy() {
    this.chart?.destroy()
  }
}

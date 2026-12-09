import type { ChartStyle } from '@/components/chart-style/chart-style.ts'

export interface ChartAxis {
  name: string
  value: string
  type?: 'x' | 'y' | 'series' | 'other-info'
  'multi-quota'?: boolean
  hidden?: boolean
  formatNumber?: boolean
}

export interface ChartData {
  [key: string]: any
}

export type ChartTypes = 'table' | 'bar' | 'column' | 'line' | 'pie'

export abstract class BaseChart {
  id: string
  _name: string = 'base-chart'
  axis: Array<ChartAxis> = []
  data: Array<ChartData> = []
  showLabel: boolean = false
  formatNumberFields: Array<string> = []
  /** Declarative appearance overrides (chart-style layer); {} = renderer
   *  defaults. Set by ChartComponent before init() from the chart object's
   *  `style` member. */
  style: ChartStyle = {}

  constructor(id: string, name: string) {
    this.id = id
    this._name = name
  }

  init(axis: Array<ChartAxis>, data: Array<ChartData>, formatNumberFields: Array<string>): void {
    this.axis = axis
    this.data = data
    this.formatNumberFields = formatNumberFields
  }

  abstract render(): void

  abstract destroy(): void
}

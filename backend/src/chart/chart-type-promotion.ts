// chart-type-promotion — the deterministic backstop for the chart round.
//
// The generate_chart prompt tells the model that a few rows are still a
// series, but a model may still read 3 daily points as "tiny" and answer
// `table`. When the SQL round (judging from the question alone) asked for an
// axis chart AND the executed rows really are a time series, the SQL round's
// type wins and the series is bound straight from the columns.
//
// Known limitations (deliberate, to keep the rule conservative):
// - A date column is recognised only by its VALUES (Date instances or
//   date-like strings such as 2024-05-01 / 2024/5/1 / 2024-05 /
//   2024-05-01 10:00:00). An integer `20240501` key is not detected — the
//   model's own choice stands.
// - The first date-like column becomes xField and the first numeric column
//   yField; a multi-measure series or a seriesField split is not inferred.
// - When the SQL round also said `table` nothing is promoted — a question that
//   genuinely wants a list is left alone.
//
// Pure function, no Nest deps (same contract as chart-object.builder).

import { AXIS_CHART_TYPES } from './chart-object.builder';

/** 2024-05-01 · 2024/5/1 · 2024.05.01 · 2024-05 · 2024-05-01 10:00 ·
 *  2024-05-01T10:00:00.123+08:00. A trailing time is optional; a bare year is
 *  not accepted (it reads as a measure). */
const DATE_LIKE =
  /^\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

function isDateLike(v: unknown): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  return typeof v === 'string' && DATE_LIKE.test(v.trim());
}

function isNumeric(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'bigint') return true;
  if (typeof v !== 'string') return false;
  const s = v.trim();
  // A date-like string is never a measure even though "2024-05" could
  // otherwise parse as something number-like.
  return s !== '' && !isDateLike(s) && Number.isFinite(Number(s));
}

/** 'time' when every present value is date-like, 'number' when every present
 *  value is numeric, otherwise 'other'. An all-null column is 'other'. */
function classify(values: readonly unknown[]): 'time' | 'number' | 'other' {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length === 0) return 'other';
  if (present.every(isDateLike)) return 'time';
  if (present.every(isNumeric)) return 'number';
  return 'other';
}

export interface PromotedSeries {
  chartType: 'bar' | 'column' | 'line';
  /** Field bindings in the generate_chart config shape; `seriesField: null`
   *  overrides whatever the table answer carried. */
  config: { xField: string; yField: string; seriesField: null };
}

/** Promote a `table` chart answer to the SQL round's axis chart when the rows
 *  are a time series. Returns null whenever any precondition fails — the
 *  caller then keeps the model's own answer untouched. */
export function promoteTableToSeries(
  chartType: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  suggested: string | undefined,
): PromotedSeries | null {
  if (chartType.trim().toLowerCase() !== 'table') return null;
  const type = suggested?.trim().toLowerCase();
  if (!type || !AXIS_CHART_TYPES.has(type)) return null;
  // One point is not a trend; two is the shortest series worth drawing.
  if (rows.length < 2 || columns.length < 2) return null;

  const columnValues = (i: number): unknown[] => rows.map((r) => r[i]);
  const xIndex = columns.findIndex(
    (_, i) => classify(columnValues(i)) === 'time',
  );
  if (xIndex === -1) return null;
  const yIndex = columns.findIndex(
    (_, i) => i !== xIndex && classify(columnValues(i)) === 'number',
  );
  if (yIndex === -1) return null;

  return {
    chartType: type as PromotedSeries['chartType'],
    config: {
      xField: columns[xIndex],
      yField: columns[yIndex],
      seriesField: null,
    },
  };
}

/** A generate_chart answer: the model's `{chartType, config}` pair. */
export interface ChartAnswer {
  chartType: string;
  config: Record<string, unknown>;
}

/** The answer to persist: the model's own, or — when the table → series rule
 *  fires — the promoted series with the model's other config keys (e.g. title)
 *  kept. In the audit trail the promotion shows as a `table` ChatLog answer
 *  next to an axis-type chartAnswer. */
export function promoteChart(
  chart: ChartAnswer,
  result: { columns: readonly string[]; rows: readonly (readonly unknown[])[] },
  suggested: string | undefined,
): ChartAnswer {
  const promoted = promoteTableToSeries(
    chart.chartType,
    result.columns,
    result.rows,
    suggested,
  );
  if (!promoted) return chart;
  return {
    chartType: promoted.chartType,
    config: { ...chart.config, ...promoted.config },
  };
}

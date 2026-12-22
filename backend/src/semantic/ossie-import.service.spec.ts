// OssieImportService spec — ownership + table/field existence filtering and
// the hand-off to the two existing import services, against mocks. The row
// shaping is pinned by ossie-import.spec.
import { BadRequestException } from '@nestjs/common';
import { tr } from '../common/i18n/translate';
import { OssieImportService } from './ossie-import.service';
import { emptyScopeCounts, type ImportSummary } from './import-values';

const DOC = {
  semantic_model: {
    tables: [
      {
        name: 'sales',
        description: 'orders',
        columns: [
          { name: 'region', description: 'area' },
          { name: 'ghost_col', description: 'x' },
        ],
      },
      { name: 'ghost', description: 'nope' },
    ],
    measures: [
      { name: 'Total', expr: 'sum(sales.amount)' },
      { name: 'Bad col', expr: 'sum(sales.ghost_col)' },
      { name: 'Bad table', expr: 'sum(ghost.amount)' },
      { name: 'Composite', expr: 'sum(sales.amount) / count(*)' },
    ],
  },
};

function makeSut() {
  const summary: ImportSummary = {
    applied: 0,
    by_scope: emptyScopeCounts(),
    failed: [],
  };
  const datasourceService = {
    findOne: jest.fn().mockResolvedValue({
      id: 1,
      tables: [
        {
          tableName: 'sales',
          fields: [
            { fieldName: 'id' },
            { fieldName: 'region' },
            { fieldName: 'amount' },
          ],
        },
      ],
    }),
  };
  const semanticImport = { importJson: jest.fn().mockResolvedValue(summary) };
  const metricImport = {
    importJsonMetrics: jest.fn().mockResolvedValue(summary),
  };
  const service = new OssieImportService(
    datasourceService as never,
    semanticImport as never,
    metricImport as never,
  );
  return { service, datasourceService, semanticImport, metricImport };
}

describe('OssieImportService', () => {
  it('rejects broken YAML and non-Ossie documents with a 400 before touching anything', async () => {
    const m = makeSut();
    await expect(
      m.service.importYaml(1, 'a: [unclosed'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(m.service.importYaml(1, 'foo: bar')).rejects.toThrow(
      tr('semantic.ossie_bad_document'),
    );
    expect(m.datasourceService.findOne).not.toHaveBeenCalled();
    expect(m.semanticImport.importJson).not.toHaveBeenCalled();
  });

  it('keeps only rows the datasource can hold and reports the rest per row', async () => {
    const m = makeSut();
    const out = await m.service.importDocument(1, DOC);
    expect(m.datasourceService.findOne).toHaveBeenCalledWith(1);
    expect(m.semanticImport.importJson).toHaveBeenCalledWith([
      expect.objectContaining({ entity_type: 'table', table_name: 'sales' }),
      expect.objectContaining({
        entity_type: 'field',
        table_name: 'sales',
        field_name: 'region',
      }),
    ]);
    expect(m.metricImport.importJsonMetrics).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'Total',
        table_name: 'sales',
        field_name: 'amount',
        aggregation: 'SUM',
      }),
    ]);
    // document order: the ghost column precedes the ghost table in the YAML
    expect(out.failed.map((f) => f.row)).toEqual([
      'measure:Composite',
      'field:sales.ghost_col',
      'table:ghost',
      'metric:Bad col',
      'metric:Bad table',
    ]);
    expect(out.failed[0].reason).toBe(tr('semantic.ossie_non_atomic_expr'));
    expect(out.failed[1].reason).toBe(
      tr('semantic.ossie_field_not_in_table', {
        table: 'sales',
        field: 'ghost_col',
      }),
    );
    expect(out.failed[2].reason).toBe(
      tr('semantic.table_not_in_datasource', { name: 'ghost' }),
    );
  });

  it('a part import consults only its own import service; an Ossie 404 propagates', async () => {
    const m = makeSut();
    await m.service.importDocument(1, DOC, 'metrics');
    expect(m.semanticImport.importJson).not.toHaveBeenCalled();
    expect(m.metricImport.importJsonMetrics).toHaveBeenCalledTimes(1);
    m.datasourceService.findOne.mockRejectedValue(new Error('404'));
    await expect(m.service.importYaml(1, JSON.stringify(DOC))).rejects.toThrow(
      '404',
    );
  });
});

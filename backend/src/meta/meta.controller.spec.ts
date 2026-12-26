// MetaController spec — locks the ApiKey-authenticated external ingestion
// surface. The controller validates each batch body (non-empty array, ≤5000
// rows) before delegating to the import services, and passes the ApiKeyGuard
// user straight to the regression trigger. Import/validation logic itself is
// covered by the semantic/metric import service specs.
import { BadRequestException } from '@nestjs/common';
import { MetaController } from './meta.controller';
import { SemanticImportService } from '../semantic/semantic-import.service';
import { MetricImportService } from '../semantic/metric-import.service';
import { RegressionService } from '../regression/regression.service';
import { OssieImportService } from '../semantic/ossie-import.service';
import { mockService, type ServiceMock } from '../testing/service-mock';

describe('MetaController', () => {
  let importService: { importJson: jest.Mock };
  let metricImportService: ServiceMock<MetricImportService>;
  let regressionService: { startApiRun: jest.Mock };
  let ossieImport: { importDocument: jest.Mock };
  let controller: MetaController;

  beforeEach(() => {
    importService = { importJson: jest.fn() };
    metricImportService = mockService(MetricImportService);
    regressionService = { startApiRun: jest.fn() };
    ossieImport = { importDocument: jest.fn() };
    controller = new MetaController(
      importService as unknown as SemanticImportService,
      metricImportService,
      regressionService as unknown as RegressionService,
      ossieImport as unknown as OssieImportService,
    );
  });

  describe('importSemantics', () => {
    it('delegates a valid row array to SemanticImportService.importJson', async () => {
      const rows = [{ table_name: 't1' }, { table_name: 't2' }];
      const result = { applied: 2, failed: [] };
      importService.importJson.mockResolvedValue(result);
      await expect(controller.importSemantics(rows as never)).resolves.toEqual(
        result,
      );
      expect(importService.importJson).toHaveBeenCalledWith(rows);
    });

    // The handler is sync — BadRequestException throws before a promise
    // exists, so these are plain sync throw assertions.
    it('rejects a non-array body', () => {
      expect(() => controller.importSemantics({ table_name: 't1' })).toThrow(
        BadRequestException,
      );
      expect(importService.importJson).not.toHaveBeenCalled();
    });

    it('rejects an empty array', () => {
      expect(() => controller.importSemantics([] as never)).toThrow(
        BadRequestException,
      );
      expect(importService.importJson).not.toHaveBeenCalled();
    });

    it('rejects a batch above 5000 rows', () => {
      expect(() =>
        controller.importSemantics(new Array(5001).fill({}) as never),
      ).toThrow(BadRequestException);
      expect(importService.importJson).not.toHaveBeenCalled();
    });
  });

  describe('importMetrics', () => {
    it('delegates a valid row array to MetricImportService.importJsonMetrics', async () => {
      const rows = [{ name: 'pv' }];
      const result = { applied: 1, failed: [] };
      metricImportService.importJsonMetrics.mockResolvedValue(result);
      await expect(controller.importMetrics(rows as never)).resolves.toEqual(
        result,
      );
      expect(metricImportService.importJsonMetrics).toHaveBeenCalledWith(rows);
    });

    it('rejects a non-array body', () => {
      expect(() => controller.importMetrics(null)).toThrow(BadRequestException);
      expect(metricImportService.importJsonMetrics).not.toHaveBeenCalled();
    });

    it('rejects an empty array', () => {
      expect(() => controller.importMetrics([] as never)).toThrow(
        BadRequestException,
      );
      expect(metricImportService.importJsonMetrics).not.toHaveBeenCalled();
    });

    it('rejects a batch above 5000 rows', () => {
      expect(() =>
        controller.importMetrics(new Array(5001).fill({}) as never),
      ).toThrow(BadRequestException);
      expect(metricImportService.importJsonMetrics).not.toHaveBeenCalled();
    });
  });

  describe('importStandards', () => {
    it('delegates a valid row array to MetricImportService.importJsonStandards', async () => {
      const rows = [{ kind: 'unit', name: 'kg' }];
      const result = { applied: 1, failed: [] };
      metricImportService.importJsonStandards.mockResolvedValue(result);
      await expect(controller.importStandards(rows as never)).resolves.toEqual(
        result,
      );
      expect(metricImportService.importJsonStandards).toHaveBeenCalledWith(
        rows,
      );
    });

    it('rejects a non-array body', () => {
      expect(() => controller.importStandards('nope' as never)).toThrow(
        BadRequestException,
      );
      expect(metricImportService.importJsonStandards).not.toHaveBeenCalled();
    });

    it('rejects an empty array', () => {
      expect(() => controller.importStandards([] as never)).toThrow(
        BadRequestException,
      );
      expect(metricImportService.importJsonStandards).not.toHaveBeenCalled();
    });

    it('rejects a batch above 5000 rows', () => {
      expect(() =>
        controller.importStandards(new Array(5001).fill({}) as never),
      ).toThrow(BadRequestException);
      expect(metricImportService.importJsonStandards).not.toHaveBeenCalled();
    });
  });

  // ─── Ossie bodies (semantic-layer plan M5) ──────────────────────────────

  describe('Ossie bodies', () => {
    const doc = { semantic_model: { tables: [{ name: 'orders' }] } };

    it('format: ossie delegates to OssieImportService with the numeric datasource id and the part', async () => {
      const out = { applied: 1, failed: [] };
      ossieImport.importDocument.mockResolvedValue(out);
      await expect(
        controller.importSemantics({
          format: 'ossie',
          datasource_id: '5',
          document: doc,
        }),
      ).resolves.toBe(out);
      expect(ossieImport.importDocument).toHaveBeenCalledWith(
        5,
        doc,
        'semantics',
      );
      expect(importService.importJson).not.toHaveBeenCalled();
    });

    it('importMetrics routes the same body with the metrics part', async () => {
      ossieImport.importDocument.mockResolvedValue({});
      await controller.importMetrics({
        format: 'ossie',
        datasource_id: 5,
        document: doc,
      });
      expect(ossieImport.importDocument).toHaveBeenCalledWith(
        5,
        doc,
        'metrics',
      );
      expect(metricImportService.importJsonMetrics).not.toHaveBeenCalled();
    });

    it('an Apache Ossie document is recognised by its semantic_model without format', async () => {
      ossieImport.importDocument.mockResolvedValue({});
      await controller.importSemantics({
        datasource_id: 5,
        document: doc,
      });
      expect(ossieImport.importDocument).toHaveBeenCalledWith(
        5,
        doc,
        'semantics',
      );
    });

    it('the document may be the body itself (no `document` key)', async () => {
      ossieImport.importDocument.mockResolvedValue({});
      const body = { ...doc, datasource_id: 5 };
      await controller.importSemantics(body);
      expect(ossieImport.importDocument).toHaveBeenCalledWith(
        5,
        body,
        'semantics',
      );
    });

    it('a non-object body is not an Ossie request and falls through to the 400', () => {
      expect(() => controller.importSemantics('ossie')).toThrow(
        BadRequestException,
      );
      expect(ossieImport.importDocument).not.toHaveBeenCalled();
    });

    it('a body that is neither format: ossie nor an Ossie document falls through', () => {
      expect(() =>
        controller.importSemantics({ datasource_id: 5, rows: [] }),
      ).toThrow(BadRequestException);
      expect(ossieImport.importDocument).not.toHaveBeenCalled();
    });

    it('format: ossie without a usable datasource_id is a 400', () => {
      for (const body of [
        { format: 'ossie' },
        { format: 'ossie', datasource_id: 'abc' },
        { format: 'ossie', datasource_id: 0 },
        { format: 'ossie', datasource_id: -1 },
      ]) {
        expect(() => controller.importSemantics(body as never)).toThrow(
          BadRequestException,
        );
      }
      expect(ossieImport.importDocument).not.toHaveBeenCalled();
    });

    it('format: ossie with a non-document body is a 400', () => {
      expect(() =>
        controller.importSemantics({
          format: 'ossie',
          datasource_id: 5,
          document: 'not a model',
        }),
      ).toThrow(BadRequestException);
      expect(ossieImport.importDocument).not.toHaveBeenCalled();
    });
  });

  it('runRegression forwards the ApiKeyGuard user to startApiRun', async () => {
    const user = { id: 3, account: 'ci-bot', oid: 1 };
    const run = { runId: 11 };
    regressionService.startApiRun.mockResolvedValue(run);
    await expect(controller.runRegression(user as never)).resolves.toEqual(run);
    expect(regressionService.startApiRun).toHaveBeenCalledWith(user);
  });
});

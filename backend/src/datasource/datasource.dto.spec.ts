import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { DatasourcePreviewDataDto } from './datasource.dto';

// PREVIEW-500: POST /datasource/previewData/:id with a body lacking `table`
// reached the service and died on body.table.id with a TypeError 500.
describe('DatasourcePreviewDataDto', () => {
  it.each([
    ['a missing table', {}],
    ['a null table', { table: null }],
    ['a string table', { table: 'orders' }],
    ['an array table', { table: [{ id: 11 }] }],
    ['a table without a numeric id', { table: { id: 'abc' } }],
  ])('rejects %s', async (_label, body) => {
    const dto = plainToInstance(DatasourcePreviewDataDto, body);
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('table');
  });

  it('accepts a table id with the optional fields array', async () => {
    const dto = plainToInstance(DatasourcePreviewDataDto, {
      table: { id: 11 },
      fields: [{ fieldName: 'uid' }],
    });
    expect(await validate(dto)).toHaveLength(0);
  });
});

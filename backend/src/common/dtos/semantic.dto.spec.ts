// SemanticProposalItemDto — the accept contract of POST /system/semantic/propose/accept.
// The proposal RESPONSE may carry kind 'empty' (semantic-layer plan M3: an
// all-null column), but the accept DTO deliberately does not list it: the
// global validation pipe turns such an item into a 400 before anything is
// written, so the UI can only show it as a hint.
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { SemanticProposalItemDto } from './semantic.dto';

const base = { datasource_id: 1, table_name: 'sales', field_name: 'region' };

describe('SemanticProposalItemDto', () => {
  it.each(['role', 'enum', 'metric'] as const)(
    'accepts kind %s',
    async (kind) => {
      const dto = plainToInstance(SemanticProposalItemDto, { ...base, kind });
      expect(await validate(dto)).toHaveLength(0);
    },
  );

  it("rejects the response-only kind 'empty' (plan M3)", async () => {
    const dto = plainToInstance(SemanticProposalItemDto, {
      ...base,
      kind: 'empty',
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('kind');
  });
});

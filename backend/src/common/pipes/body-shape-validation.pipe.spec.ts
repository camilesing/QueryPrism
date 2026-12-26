import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, ValidateNested } from 'class-validator';
import { BodyShapeValidationPipe } from './body-shape-validation.pipe';

class ItemDto {
  @IsString()
  name!: string;
}
class BodyDto {
  @IsString()
  name!: string;
  @IsOptional()
  @IsInt()
  id?: number;
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => ItemDto)
  items?: ItemDto[];
}

describe('BodyShapeValidationPipe (FUZZ-01: an object stored as "[object Object]")', () => {
  const pipe = new BodyShapeValidationPipe({
    whitelist: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const body = (v: unknown) =>
    pipe.transform(v, { metatype: BodyDto, type: 'body' });

  it('keeps the feature: a numeric string reaches @IsInt() as a number', async () => {
    await expect(body({ name: 'ws', id: '5' })).resolves.toMatchObject({
      name: 'ws',
      id: 5,
    });
  });

  it('refuses an object / array implicit conversion would collapse into a scalar', async () => {
    await expect(body({ name: {} })).rejects.toThrow(
      'name must not be an object or array',
    );
    await expect(body({ name: { nested: true } })).rejects.toThrow(
      BadRequestException,
    );
    // an array is never collapsed: class-transformer keeps it and
    // @IsString() / @IsInt() refuse it themselves (400, "Bad Request")
    await expect(body({ name: ['a', 'b'] })).rejects.toThrow('Bad Request');
    await expect(body({ name: 'ws', id: ['5'] })).rejects.toThrow(
      'Bad Request',
    );
  });

  it('names the path of a nested collapse and lets a well-formed body through', async () => {
    await expect(body({ name: 'ws', items: [{ name: {} }] })).rejects.toThrow(
      'items[0].name must not be an object or array',
    );
    await expect(
      body({ name: 'ws', items: [{ name: 'x' }] }),
    ).resolves.toBeInstanceOf(BodyDto);
  });

  it('leaves a key the whitelist stripped alone (an unknown array / object)', async () => {
    // the ds_permission save sends `permission_list: []`, which no DTO declares
    await expect(
      body({ name: 'ws', permission_list: [], extra: { nested: 1 } }),
    ).resolves.toBeInstanceOf(BodyDto);
  });

  it('does not look at a parameter without a class DTO', async () => {
    await expect(
      pipe.transform({ name: {} }, { metatype: Object, type: 'body' }),
    ).resolves.toEqual({ name: {} });
  });
});

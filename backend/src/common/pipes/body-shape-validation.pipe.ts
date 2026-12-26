// body-shape-validation.pipe — the APP_PIPE. nestjs-i18n's ValidationPipe
// (localized class-validator texts, whitelist + transform) plus the one rule
// the DTOs cannot express themselves: `enableImplicitConversion` — which turns
// a form / query `"5"` into the number a `@IsInt()` field needs — also coerces
// any OBJECT to the property's scalar type BEFORE validation. `name: {}`
// reached `@IsString()` as "[object Object]" and was stored (workspace,
// embedded app, MCP integration, ds_permission — FUZZ-01). Once the parent
// pipe has validated the entity, the plain body and the entity are walked in
// parallel: a value that was an object or array in the body and is a scalar
// on the entity is refused with 400 `validation.not_object`, naming the path
// (`permissions[0].name`). A key the whitelist stripped (an unknown object
// or array under it) is absent on the entity and is left alone. Known
// limitations: numbers / booleans arriving as
// strings ("5", "true") are still converted — that is the feature; a route
// whose body is a plain interface never reaches this rule and checks its own
// shape (dashboard.service requireName).
import { BadRequestException, type ArgumentMetadata } from '@nestjs/common';
import { I18nValidationPipe } from 'nestjs-i18n';
import { tr } from '../i18n/translate';

/** An object or array in the body — not a Buffer / Date a transform or an
 *  upload may carry. (An ARRAY is in fact never collapsed — class-transformer
 *  keeps it and the scalar decorator refuses it — it is walked so a nested
 *  object inside one is still caught.) */
const isStructured = (v: unknown): v is Record<string, unknown> | unknown[] =>
  typeof v === 'object' &&
  v !== null &&
  !Buffer.isBuffer(v) &&
  !(v instanceof Date);

export class BodyShapeValidationPipe extends I18nValidationPipe {
  async transform(
    value: unknown,
    metadata: ArgumentMetadata,
  ): Promise<unknown> {
    const entity: unknown = await super.transform(value, metadata);
    // Only a class DTO is validated (and thus converted) by the parent;
    // a parameter without one comes back as sent.
    if (this.toValidate(metadata)) {
      refuseCollapsed(value, entity);
    }
    return entity;
  }
}

function refuseCollapsed(plain: unknown, entity: unknown, path = ''): void {
  if (!isStructured(plain)) return;
  if (!isStructured(entity)) {
    // absent on the entity — a key the whitelist stripped (an unknown array
    // or object under it is simply dropped), or an optional left out
    if (entity === undefined || entity === null) return;
    throw new BadRequestException(
      tr('validation.not_object', { property: path || 'body' }),
    );
  }
  if (Array.isArray(plain)) {
    const items = entity as unknown[];
    plain.forEach((item, i) =>
      refuseCollapsed(item, items[i], `${path}[${i}]`),
    );
    return;
  }
  const record = entity as Record<string, unknown>;
  for (const [key, item] of Object.entries(plain)) {
    refuseCollapsed(item, record[key], path ? `${path}.${key}` : key);
  }
}

// Types DatasourceService works with. The controller declares matching
// interfaces for the request bodies; these are the service-side shapes.
//
// `DatasourceMutateInput` is loose on purpose: `configuration` is
// `string | object` so BOTH the new contract (frontend pre-encrypts → string
// stored verbatim) and the legacy Phase 2 controller (object → encrypted by
// the service) typecheck; the service duck-types it at runtime via
// `normalizeConfiguration`.

import type { Prisma } from '@prisma/client';

export type DatasourceMutateInput = {
  name: string;
  description?: string | null;
  type: string;
  configuration?: string | object | null;
  status?: string;
  tables?: { table_name: string; table_comment?: string | null }[];
};

/** Snake_case body for editTable/editField — only `checked` + `custom_comment`
 *  are persisted. */
export type TableEditBody = {
  id: number;
  custom_comment?: string | null;
  checked?: boolean;
};

export type FieldEditBody = {
  id: number;
  custom_comment?: string | null;
  checked?: boolean;
};

/** Table row with the fields include the keyword scorer needs. */
export type TableWithFields = Prisma.TableGetPayload<{
  include: {
    fields: {
      select: { fieldName: true; fieldComment: true; customComment: true };
    };
  };
}>;

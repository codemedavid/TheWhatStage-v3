// JSON Schema for each kind's config blob.
//
// An API caller has to write `action_pages.config` by hand, and each kind's
// shape lives in its own zod schema. Deriving JSON Schema from those same
// schemas keeps the documented shape and the enforced shape identical.

import { z } from 'zod'
import { BookingConfigSchema } from '@/app/a/[slug]/_kinds/booking/schema'
import { formConfigSchema } from '@/app/a/[slug]/_kinds/form/schema'
import { QualificationConfigSchema } from '@/app/a/[slug]/_kinds/qualification/schema'
import { RealestateConfigSchema } from '@/app/a/[slug]/_kinds/realestate/schema'
import { SalesConfigSchema } from '@/app/a/[slug]/_kinds/sales/schema'
import type { ActionPageKind } from './kinds'

const CONFIG_SCHEMAS: Partial<Record<ActionPageKind, z.ZodType>> = {
  form: formConfigSchema,
  booking: BookingConfigSchema,
  qualification: QualificationConfigSchema,
  sales: SalesConfigSchema,
  realestate: RealestateConfigSchema,
}

/**
 * JSON Schema for one kind's config, or null for a kind with no dedicated
 * schema (catalog, whose config is assembled from the product catalogue).
 */
export function actionPageConfigJsonSchema(kind: ActionPageKind): unknown {
  const schema = CONFIG_SCHEMAS[kind]
  if (!schema) return null
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })
}

import { resolve } from 'node:path'
export {
  EXAMPLE_LABELER,
  ADMIN_PASSWORD,
  JWT_SECRET,
} from '../../.reference/atproto/packages/dev-env/src/const.ts'
export { SeedClient } from '../../.reference/atproto/packages/dev-env/src/seed/client.ts'
export const assetPath = (name: string) =>
  resolve('.reference/atproto/packages/dev-env/assets', name)

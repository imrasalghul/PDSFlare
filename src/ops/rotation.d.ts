import type { DidString } from '@atproto/syntax'
import type { RotateKeysContext } from 'pds-upstream/scripts/rotate-keys.js'

// The build exposes the existing batch helper and reports failures to the CLI.
declare module 'pds-upstream/scripts/rotate-keys.js' {
  export function rotateKeysForRepos(
    ctx: RotateKeysContext,
    dids: DidString[],
    concurrency: number,
    onSuccess: (did: DidString) => void,
    onFailure: (did: DidString, stage: string) => void,
  ): Promise<void>
}

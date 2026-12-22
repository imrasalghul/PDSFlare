import { randomBytes } from 'node:crypto'
import { inject, test } from 'vitest'
import { TestNetwork, TestNetworkNoAppView } from './dev-env.mjs'
import { seededFixture } from './node_modules/@atproto/dev-env/dist/fixtures.js'

function networkFixture(withAppView: boolean) {
  let creating
  return test
    .extend('networkOptions', { scope: 'file' }, {})
    .extend('network', { scope: 'file' }, async ({ networkOptions }, { onCleanup }) => {
      creating ??= withAppView
        ? TestNetwork.create({
            ...networkOptions,
            dbPostgresUrl: inject('pgUrl'),
            dbPostgresSchema:
              'test' +
              Array.from(randomBytes(12), (b) => String.fromCharCode(97 + (b % 26))).join(''),
          })
        : TestNetworkNoAppView.create(networkOptions)
      const network = await creating
      onCleanup(() => network.close())
      return network
    })
}
export const noAppViewTest = networkFixture(false)
export const networkTestWithSeed = (seed) =>
  networkFixture(true).extend('sc', { scope: 'file' }, seededFixture(seed))
export const noAppViewTestWithSeed = (seed) =>
  noAppViewTest.extend('sc', { scope: 'file' }, seededFixture(seed))

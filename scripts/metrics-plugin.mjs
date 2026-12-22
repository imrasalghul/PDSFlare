import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const registry = JSON.stringify(
  fileURLToPath(new URL('../src/monitoring/registry.ts', import.meta.url)),
)

export function metricsPlugin() {
  return {
    name: 'pds-metrics',
    setup(build) {
      build.onLoad(
        { filter: /[/\\]@atproto[/\\]pds[/\\]dist[/\\]events\.js$/ },
        async ({ path }) => {
          const source = await readFile(path, 'utf8')
          const setup =
            /^import \{ SeverityNumber,[\s\S]*?const logger = logs\.getLogger\('@atproto\/pds'\);/
          const logger =
            /#log\(eventName, attributes, level = 'info'\) \{[\s\S]*?(?=    accountCreated\()/
          if (!setup.test(source) || !logger.test(source))
            throw new Error('Review upstream event instrumentation')
          // The event records include personal identifiers. Keep only upstream
          // counter and histogram calls, which have bounded attributes.
          const contents = source
            .replace(
              setup,
              `import { ValueType } from '@opentelemetry/api'; import { meter } from ${registry};`,
            )
            .replace(logger, '#log() {}\n')
          return { contents, loader: 'js' }
        },
      )
    },
  }
}

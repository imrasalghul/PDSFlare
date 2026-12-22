import { copyFile, mkdir } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { WorkerConfigSchema } from '@cloudflare/config'
import {
  cleanBuildOutputDir,
  getWorkerBundleDir,
  writeAssets,
  writeRootConfig,
  writeWorkerConfig,
  readBuildOutput,
} from '@cloudflare/build-output-utils'
import config from '../cloudflare.config.ts'

export async function output() {
  const root = process.cwd()
  const worker = WorkerConfigSchema.parse(config.worker)
  const buildContext = { mode: 'production', isPreview: false }
  await cleanBuildOutputDir(root)
  await writeRootConfig({ root, buildContext })
  const dir = getWorkerBundleDir(root)
  await mkdir(dir, { recursive: true })
  await copyFile(worker.entrypoint, join(dir, 'worker.mjs'))
  await writeAssets({ root, sourceDirectory: resolve('dist/assets') })
  await writeWorkerConfig({
    root,
    config: worker,
    manifest: {
      type: 'complete',
      mainModule: 'worker.mjs',
      modules: { 'worker.mjs': { type: 'esm' } },
    },
  })
  await readBuildOutput(root)
}
if (import.meta.main) await output()

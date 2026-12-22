import { Buffer } from 'node:buffer'
import { AwsClient } from 'aws4fetch'

// The upstream KmsKeypair owns public-key parsing, DID formatting and
// signature normalization. This is the AWS JSON 1.1 transport it needs.
export class KMS {
  private readonly endpoint: URL
  private readonly aws: AwsClient

  constructor() {
    const {
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
      AWS_SESSION_TOKEN: sessionToken,
      AWS_REGION,
      AWS_DEFAULT_REGION,
    } = process.env
    const region = AWS_REGION || AWS_DEFAULT_REGION
    if (!region || !/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) {
      throw new Error('Set AWS_REGION for the PLC rotation key')
    }
    if (!accessKeyId || !secretAccessKey) throw new Error('AWS credentials required for KMS')
    const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
    this.endpoint = new URL(`https://kms.${region}.${domain}/`)
    this.aws = new AwsClient({
      accessKeyId,
      secretAccessKey,
      sessionToken,
      region,
      service: 'kms',
      retries: 2,
    })
  }

  private async call(operation: 'GetPublicKey' | 'Sign', body: Record<string, string>) {
    const response = await this.aws.fetch(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `TrentService.${operation}`,
      },
      aws: { allHeaders: true },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`KMS ${operation} failed with HTTP ${response.status}`)
    }
    return response.json<{ PublicKey?: string; Signature?: string }>()
  }

  async getPublicKey(input: { KeyId: string }) {
    const result = await this.call('GetPublicKey', { KeyId: input.KeyId })
    return { PublicKey: result.PublicKey && Buffer.from(result.PublicKey, 'base64') }
  }

  async sign(input: { KeyId: string; Message: Uint8Array; SigningAlgorithm: string }) {
    const result = await this.call('Sign', {
      KeyId: input.KeyId,
      Message: Buffer.from(input.Message).toString('base64'),
      SigningAlgorithm: input.SigningAlgorithm,
    })
    return { Signature: result.Signature && Buffer.from(result.Signature, 'base64') }
  }
}

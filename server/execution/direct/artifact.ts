import { digest, ensure, fields, text } from '../../agent/guard.ts'
export type Bundle = Readonly<{
  inputHash: string
  js: string
  css: string
  api: string
  release: string
}>
/** Recompute identity from both bundles and the trusted input. Only the trusted catalog provides approval. */
export function unpack(value: unknown, expected: { inputHash: string; release: string }): Bundle {
  fields(value, ['inputHash', 'js', 'css', 'api', 'release'])
  const { inputHash, js, css, api, release } = value
  ensure(
    typeof inputHash === 'string' &&
      /^[0-9a-f]{64}$/.test(inputHash) &&
      inputHash === expected.inputHash &&
      text(js, 800000) &&
      typeof css === 'string' &&
      css.length <= 128000 &&
      text(api, 192000) &&
      Buffer.byteLength(js + css + api) <= 1048576 &&
      release === expected.release &&
      release === digest(JSON.stringify([inputHash, js, css, api])),
    'ARTIFACT',
  )
  return Object.freeze({ inputHash, js, css, api, release })
}

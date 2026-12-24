import { createInterface } from 'node:readline/promises'
import { ensure, record } from '../../server/agent/guard.ts'
import { candidate } from '../../server/execution/candidate.ts'

/** Explicitly approve a complete, rehashed candidate. Escape terminal control characters. */
export async function review(raw: unknown) {
  ensure(record(raw), 'SOURCE')
  const source = candidate(raw.files)
  ensure(source.inputHash === raw.inputHash, 'HASH')
  for (const file of source.files) {
    ensure(!/[\p{Cf}\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(file.source), 'CONTROL')
    console.log('\n---', file.path, '---\n' + file.source)
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(
      '审阅全部源码后输入摘要，其他输入拒绝构建 ' + source.inputHash + '\n',
    )
    return answer.trim() === source.inputHash ? source.inputHash : 'reject'
  } finally {
    rl.close()
  }
}

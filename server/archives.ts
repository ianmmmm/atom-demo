import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Sample } from '../shared/contracts.ts'

const catalog = [
  ['split1', 'AA 分账器', '输入总额和人数，计算每人应付的金额。'],
  ['todo1', '待办清单', '添加、勾选或删除事项，重跑后检查本机记录。'],
  ['todo3', '表单待办', '在输入框按回车，验证原生表单和本机存储。'],
] as const

/** Load only reviewed records and strip the original model request and response metadata. */
export async function archives(includeQuiz = false): Promise<Sample[]> {
  const records = includeQuiz
    ? [...catalog, ['quiz1', '三题测验', '完成三道加法题，交卷计分后可以重来。'] as const]
    : catalog
  return Promise.all(
    records.map(async ([id, title, description]) => {
      const path = new URL('../validation/cd/cloud-records/C-' + id + '.json', import.meta.url)
      const record = JSON.parse(await readFile(path, 'utf8'))
      if (
        record.arm !== 'C' ||
        record.id !== id ||
        record.error ||
        typeof record.code !== 'string' ||
        createHash('sha256').update(record.code).digest('hex') !== record.hash
      )
        throw new Error('Invalid archive: ' + id)
      return { id, title, description, code: record.code, hash: record.hash }
    }),
  )
}

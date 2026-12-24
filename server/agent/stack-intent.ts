import { fullStack, profileIds, profiles, type Profile } from './profiles.ts'
import type { Input } from './context.ts'
import type { End } from './tools.ts'

const js = 'static-js-v1'
const react = 'react-ts-v1'
const choices: Record<string, readonly Profile[]> = {
  javascript: [js],
  js: [js],
  vanilla: [js],
  原生: [js],
  react: [react, fullStack],
  ts: [react, fullStack],
  typescript: [react, fullStack],
  node: [fullStack],
  nodejs: [fullStack],
  backend: [fullStack],
  后端: [fullStack],
  服务端: [fullStack],
  服务器: [fullStack],
  云端存储: [fullStack],
  云端持久化: [fullStack],
  纯前端: [js, react],
}
// Only direct implementation directives are hard constraints. Free-form intent stays with the model.
const technology =
  /^(javascript|js|vanilla|原生|react|typescript|ts|node\.?js|node|纯前端|backend|后端|服务端|服务器|云端存储|云端持久化|python|fastapi|django|flask|java|spring(?:\s*boot)?|vue(?:\.js)?|nuxt|next(?:\.js)?|angular|svelte|rust|go(?:lang)?|php|ruby|kotlin|swift|c\+\+|c#|\.net|dart|flutter|express|nestjs)(?:\s*\d+(?:\.\d+)*)?(?![a-z])/i
const directive =
  /((?:不要|不需要|无需|不允许|禁止|必须|需要|只允许|仅限|只要|不能|不得)(?:使用|采用|用)?|不用|不使用|只用|使用|采用|改用|迁移到|改为|改成|换成|切换到|基于|指定(?:为)?|(?<!应)用|(?:技术栈|语言|框架|前端|后端)(?:指定为|选用|为|是|\s*[:：])|\b(?:(?:do not|don't|never)\s+use|without|no|use|using|written in|built with|build in)\b)\s*/gi

/** Intersect recognized requirements. A topic like "介绍 Python 的页面" is not a stack request. */
function constrain(goal: string, initial: readonly Profile[]): readonly Profile[] {
  const value = goal.normalize('NFKC')
  let allowed = initial
  if (/(?:数据|记录)(?:必须|需要|要)(?:保存|存储|持久化)(?:到|在|至)?云端/.test(value))
    allowed = allowed.filter((id) => id === fullStack)
  // A technology preceding "project" or "backend" is often specified without a verb.
  const subject = /(?:^|一个|一套|开发|生成|创建|(?<!不)需要|我要|写个|做个)\s*(?=\S)/gi
  for (const match of value.matchAll(subject)) {
    const rest = value.slice(match.index + match[0].length)
    const hit = technology.exec(rest)
    if (
      hit &&
      (hit[1] === '纯前端' ||
        /^\s*(?:的\s*)?(?:项目|工程|后端|前端|应用|程序|服务|实现|开发|框架|技术栈|做|写|网站|网页|小游戏|游戏|小程序|spring\b|app\b|backend\b|frontend\b|project\b)/i.test(
          rest.slice(hit[0].length),
        ))
    ) {
      const supports = choices[hit[1]!.toLowerCase().replace('.', '')] ?? []
      allowed = allowed.filter((id) => supports.includes(id))
    }
  }
  for (const match of value.matchAll(directive)) {
    const negative = /^(?:不|禁止|无需|do|never|without|no)/i.test(match[1]!)
    let rest = value.slice(match.index + match[0].length)
    for (;;) {
      const hit = technology.exec(rest)
      if (!hit) break
      const key = hit[1]!.toLowerCase().replace('.', '')
      const supports = choices[key] ?? []
      allowed = allowed.filter((id) => supports.includes(id) !== negative)
      rest = rest.slice(hit[0].length)
      const join = /^\s*(?:\+|和|与|、|\/|搭配|配合)\s*/.exec(rest)
      if (!join && key !== '原生') break
      rest = rest.slice(join?.[0].length ?? 0).trimStart()
    }
  }
  return allowed
}

function question(base?: Profile, serverOnly = false): string {
  return base
    ? '当前工程使用' +
        profiles[base].title +
        '，暂不支持迁移。是否保留当前技术栈继续？请回复“保留当前技术栈”。'
    : serverOnly
      ? '当前全栈模式仅支持 React + TypeScript + Node.js。请回复“使用 React + TypeScript + Node.js”，或取消后新建其他模式的项目。'
      : '当前无法按指定技术栈生成。可改用原生 JavaScript、React + TypeScript 或 React + TypeScript + Node.js。请回复“使用”加完整方案名称，或取消。'
}

/** Only a user reply to this platform question can replace an unsupported directive. */
export function stackOptions(input: Input, base?: Profile, serverOnly = false): readonly Profile[] {
  const initial: readonly Profile[] = base ? [base] : profileIds
  const reply = input.clarification
  if (reply?.question === question(base, serverOnly)) {
    const answer = reply.answer.replace(/\s/g, '').toLowerCase()
    if (base) return answer === '保留当前技术栈' ? [base] : []
    return profileIds.filter(
      (id) => answer === '使用' + profiles[id].title.replace(/\s/g, '').toLowerCase(),
    )
  }
  const allowed = constrain(input.goal, initial)
  return reply ? constrain(reply.answer, allowed) : allowed
}

/** Generate the fallback prompt on the server, never from model-authored consent. */
export function stackAnswer(canClarify: boolean, base?: Profile, serverOnly = false): End {
  return {
    reason: 'answered',
    answer: {
      outcome: canClarify ? 'clarify' : 'unsupported',
      reason: base ? 'migration' : 'stack',
      source: 'platform',
      canDemo: false,
      message: canClarify
        ? question(base, serverOnly)
        : '本轮未能确认可用技术栈，未生成草稿。请重新说明需求和技术栈。',
    },
  }
}

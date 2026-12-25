import { ensure } from './guard.ts'

export const fullStack = 'atom-react-node-v1'
export const profiles = Object.freeze({
  'static-js-v1': {
    title: '原生 JavaScript',
    entry: 'client/main.js',
    contract: '浏览器 ES 模块，宿主提供 #root。仅 client 下的 .js、.css。支持纯前端 npm 包。',
  },
  'react-ts-v1': {
    title: 'React + TypeScript',
    entry: 'client/App.tsx',
    contract:
      '默认导出无参数 App 组件。client 下 .tsx、.ts、.css，shared 下 .ts。仅 client 可导入 react 和纯前端 npm 包。无服务端。',
  },
  [fullStack]: {
    title: 'React + TypeScript + Node.js',
    entry: 'client/App.tsx',
    contract:
      '默认导出 App({call})，call(action) 返回 Promise。server/api.ts 默认导出 async api(action, store)。client 下 .tsx、.ts、.css，可导入 react。shared、server 下仅 .ts。仅 server 可从 @atom/server 导入类型 Store<T extends {id:string}>。单集合 list():Promise<T[]>、add(value:Omit<T,"id">):Promise<void>、patch(id:string,value:Partial<Omit<T,"id">>):Promise<void>。自行设计类型、校验和业务规则。',
  },
})
export type Profile = keyof typeof profiles
export const profileIds = Object.freeze(Object.keys(profiles) as Profile[])
for (const profile of Object.values(profiles)) Object.freeze(profile)

/** Check a stored or model-selected ID before looking up any template metadata. */
export function assertProfile(id: unknown): asserts id is Profile {
  ensure(typeof id === 'string' && Object.hasOwn(profiles, id), 'INVALID_PROFILE')
}

const get = (id) => document.getElementById(id)
const nonce = document.currentScript.nonce
const template = document.querySelector('iframe')
template.remove()
const state = get('state')
const storageKey = 'b2c.sample'
const samples = ['todo1', 'todo2', 'book1', 'book2']
let selected = 'todo2',
  loading = false
try {
  const saved = sessionStorage.getItem(storageKey)
  if (samples.includes(saved)) selected = saved
} catch {
  /* session selection is optional */
}
let disconnect = () => {}
const publish = (s, level = '') => {
  state.textContent = s
  state.dataset.level = level
}
async function request(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(16000),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error)
  return data
}
const messages = {
  CONFLICT: '记录已更新，请重新打开',
  BUSY: '服务正在处理另一条请求，请稍后重新打开',
  FULL: '已达到 50 条试用上限',
  SESSION: '试用会话过期，请重新打开',
  INVALID: '请输入 1 到 100 个字符',
  TIMEOUT: '运行超时，请重新打开',
  RUNTIME: '后端进程异常，请重新打开',
  RENDER: '页面未渲染，请重新打开',
}
function failed(e) {
  publish(
    e.message.startsWith('RUNTIME_')
      ? '后端进程异常 · ' + e.message
      : (messages[e.message] ?? '未能确认执行结果，请重新打开'),
    'error',
  )
}

/** Keep the opaque React frame on a single host-owned collection and release. */
async function show(sample) {
  if (loading || !samples.includes(sample)) return
  loading = true
  selected = sample
  disconnect()
  get('placeholder').hidden = false
  get('placeholder').textContent = '正在加载应用…'
  const frame = template.cloneNode(false)
  frame.hidden = false
  get('meta').textContent = ''
  publish('正在连接')
  for (const k of ['book', 'todo'])
    get(k).setAttribute('aria-pressed', String(sample.startsWith(k)))
  for (const k of ['1', '2']) get('v' + k).setAttribute('aria-pressed', String(sample.endsWith(k)))
  try {
    const bundle = await request('/open', { sample })
    if (bundle.sample !== sample) throw Error('MISMATCH')
    try {
      sessionStorage.setItem(storageKey, sample)
    } catch {
      /* optional */
    }
    const channel = new MessageChannel()
    let closed = false,
      calling = false
    const timer = setTimeout(() => {
      if (!closed) {
        failed(Error('TIMEOUT'))
        loading = false
      }
    }, 16000)
    disconnect = () => {
      closed = true
      clearTimeout(timer)
      channel.port1.close()
      frame.onload = null
      frame.remove()
    }
    channel.port1.onmessage = async ({ data }) => {
      if (closed) return
      if (data.mounted) {
        clearTimeout(timer)
        return
      }
      if (data.error) {
        clearTimeout(timer)
        failed(Error('RENDER'))
        loading = false
        return
      }
      const { id, action } = data
      if (!Number.isSafeInteger(id)) return
      if (calling) {
        channel.port1.postMessage({ id, error: true })
        return
      }
      calling = true
      frame.setAttribute('aria-busy', 'true')
      loading = true
      publish('Node.js 正在处理…')
      try {
        const reply = await request('/call', {
          sample,
          release: bundle.release,
          revision: bundle.revision,
          action,
        })
        if (closed) return
        if (reply.release !== bundle.release || reply.sample !== sample) throw Error('MISMATCH')
        bundle.revision = reply.revision
        get('meta').textContent =
          '数据修订 ' + reply.revision + '  ·  构建 ' + reply.release.slice(0, 8)
        publish('Node.js 已响应 · ' + reply.elapsed + ' ms', 'ok')
        channel.port1.postMessage({ id, value: reply.rows })
      } catch (e) {
        if (!closed) {
          failed(e)
          channel.port1.postMessage({ id, error: true })
        }
      } finally {
        if (!closed) {
          loading = false
          calling = false
          frame.removeAttribute('aria-busy')
        }
      }
    }
    frame.onload = () => {
      frame.onload = null
      if (!closed) frame.contentWindow.postMessage('init', '*', [channel.port2])
    }
    const style = bundle.style.replace(/<\/style/gi, '')
    frame.srcdoc =
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; worker-src \'none\'; form-action \'none\'"><style nonce="' +
      nonce +
      '">' +
      style +
      '</style><div id="root"></div><script nonce="' +
      nonce +
      '" src="data:text/javascript;base64,' +
      bundle.client +
      '"></script></html>'
    get('placeholder').after(frame)
    get('placeholder').hidden = true
  } catch (e) {
    loading = false
    get('placeholder').textContent = '应用加载失败，请重新打开'
    failed(e)
  }
}
get('todo').onclick = () => show('todo' + selected.at(-1))
get('book').onclick = () => show('book' + selected.at(-1))
get('v1').onclick = () => show(selected.slice(0, -1) + '1')
get('v2').onclick = () => show(selected.slice(0, -1) + '2')
get('reload').onclick = () => show(selected)
void show(selected)

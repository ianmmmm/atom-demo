const el = (id) => document.getElementById(id)
const nonce = document.currentScript.nonce
const frame = document.querySelector('iframe')
const statusText = el('state')
let running = false
let pending
let closeLast = () => {}
const key = 'a3-checks'
let benchmark = JSON.parse(sessionStorage.getItem(key) || 'null')
const publish = (text, error = false) => {
  statusText.textContent = text
  statusText.toggleAttribute('data-error', error)
}
async function post(path, data) {
  const response = await fetch(path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(20000),
  })
  const value = await response.json()
  if (!response.ok) throw Error(value.error)
  return value
}
function fail(error) {
  benchmark = null
  sessionStorage.removeItem(key)
  el('bench').disabled = true
  publish(
    {
      DENIED: '无权访问，请核对浏览器身份',
      CONFLICT: '记录已变更，请重新打开',
      LIMIT: '已达到测试上限',
      CAPACITY: '测试项目已满',
      ARTIFACT: '产物验证失败，已停止加载',
      MISMATCH: '重开后记录不一致',
      TIMEOUT: '应用未就绪，请重新打开',
    }[error.message] || '未能确认云端状态，请重试',
    true,
  )
}
function encode(str) {
  const bytes = new TextEncoder().encode(str)
  let result = ''
  for (let i = 0; i < bytes.length; i += 8192)
    result += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(result)
}
/** Runs inside the isolated sample only. Wait until React is ready and verify the filter response during timed runs. */
function observe() {
  window.addEventListener('message', function listen(event) {
    if (event.data?.kind !== 'inspect' || event.source !== parent) return
    window.removeEventListener('message', listen)
    const { rows, test } = event.data
    const port = event.ports[0]
    const button = document.querySelector('[aria-pressed]')
    let pressed = false
    function poll() {
      const box = document.querySelector('input[aria-label]')
      const list = Array.from(document.querySelectorAll('li'))
      if (
        !box ||
        box.disabled ||
        list.length !== rows.length ||
        list.some(
          (node, i) =>
            node.textContent !== rows[i].title ||
            node.querySelector('input').checked !== rows[i].done,
        )
      )
        return requestAnimationFrame(poll)
      if (test && !pressed) {
        pressed = true
        const filter = document.querySelector('[aria-pressed]')
        filter.click()
        return requestAnimationFrame(() => {
          if (
            filter.getAttribute('aria-pressed') !== 'true' ||
            document.querySelectorAll('li').length !== rows.filter((r) => !r.done).length
          )
            return
          filter.click()
          requestAnimationFrame(poll)
        })
      }
      port.postMessage('ready')
    }
    requestAnimationFrame(poll)
  })
}
function details(state) {
  el('details').textContent =
    '产物 ' +
    state.release.slice(0, 8) +
    ' · 数据代次 ' +
    state.revision +
    ' · 服务 ' +
    state.boot.slice(0, 8) +
    ' · 实例 ' +
    state.instance.slice(0, 8)
}
async function measure(state, start) {
  const b = benchmark
  if (!b) return
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([state.project, state.build, state.release, state.revision, state.rows]),
    ),
  )
  const ref = Array.from(new Uint8Array(hash)).join('.')
  if (b.ref && ref !== b.ref) throw Error('MISMATCH')
  b.ref = ref
  const ms = Math.round(performance.now() - start)
  const reload = b.hot.length === 10
  const target = reload ? b.reload : b.hot
  target.push(ms)
  const show = (label, times, limit) =>
    label +
    ' ' +
    times.filter((t) => t <= limit).length +
    '/' +
    times.length +
    ' 达标 · ' +
    times.join(', ') +
    ' ms'
  b.result = show('热重开', b.hot, 2000) + '\n' + show('无缓存刷新', b.reload, 4000)
  el('metrics').textContent = b.result
  if (b.reload.length === 10) {
    sessionStorage.removeItem(key)
    benchmark = null
    el('bench').disabled = false
    frame.inert = false
    return
  }
  sessionStorage.setItem(key, JSON.stringify(b))
  if (b.hot.length === 10) location.reload()
  else void openProject(performance.now())
}
/** Relay only task actions over a private channel. The host owns identity and retry IDs. */
async function openProject(start) {
  closeLast()
  frame.hidden = true
  frame.inert = !!benchmark
  el('bench').disabled = true
  el('notice').hidden = false
  publish('正在读取版本和记录…')
  try {
    const state = await post('/open', {})
    const [js, css] = state.client
    const channel = new MessageChannel(),
      observer = new MessageChannel()
    let initial = true,
      ready = false
    const timer = setTimeout(() => fail(Error('TIMEOUT')), 18000)
    closeLast = () => {
      clearTimeout(timer)
      channel.port1.close()
      observer.port1.close()
    }
    details(state)
    publish('正在加载已构建的应用…')
    observer.port1.onmessage = async () => {
      clearTimeout(timer)
      ready = true
      publish('已保存到云端')
      el('bench').disabled = !!benchmark
      if (benchmark)
        try {
          await measure(state, start)
        } catch (e) {
          fail(e)
        }
    }
    channel.port1.onmessage = async ({ data }) => {
      const { id, action } = data
      if (initial && action.type === 'list') {
        initial = false
        channel.port1.postMessage({ id, rows: state.rows })
        frame.contentWindow.postMessage(
          { kind: 'inspect', test: !!benchmark, rows: state.rows },
          '*',
          [observer.port2],
        )
        return
      }
      if (!ready || running || pending || benchmark)
        return channel.port1.postMessage({ id, error: true })
      const command = {
        project: state.project,
        release: state.release,
        operation: crypto.randomUUID(),
        revision: state.revision,
        action,
      }
      el('bench').disabled = true
      async function submit() {
        if (running) return
        running = true
        el('retry').hidden = true
        publish('正在保存…')
        try {
          const next = await post('/call', command)
          if (
            next.operation !== command.operation ||
            next.project !== state.project ||
            next.release !== state.release
          )
            throw Error('MISMATCH')
          pending = undefined
          Object.assign(state, next)
          details(state)
          publish('已保存到云端')
          channel.port1.postMessage({ id, rows: next.rows })
          el('bench').disabled = false
        } catch (e) {
          fail(e)
          if (['LIMIT', 'CONFLICT', 'DENIED', 'INVALID'].includes(e.message)) {
            pending = undefined
            channel.port1.postMessage({ id, error: true })
          } else {
            pending = submit
            el('retry').hidden = false
          }
        } finally {
          running = false
        }
      }
      await submit()
    }
    frame.onload = () => frame.contentWindow.postMessage('init', '*', [channel.port2])
    frame.hidden = false
    el('notice').hidden = true
    const tag = (code) =>
      '<script nonce="' +
      nonce +
      '" src="data:text/javascript;base64,' +
      encode(code) +
      '"></script>'
    frame.srcdoc =
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; worker-src \'none\'"><style nonce="' +
      nonce +
      '">' +
      css +
      '</style><div id="root"></div>' +
      tag('(' + observe.toString() + ')()') +
      tag(js)
  } catch (e) {
    fail(e)
  }
}
el('retry').onclick = () => pending?.()
el('reload').onclick = () => {
  if ((running || pending) && !confirm('保存尚未确认，仍要重新打开吗？')) return
  sessionStorage.removeItem(key)
  location.reload()
}
el('bench').onclick = () => {
  benchmark = { hot: [], reload: [] }
  document.querySelector('details').open = true
  void openProject(performance.now())
}
if (benchmark) {
  document.querySelector('details').open = true
  el('metrics').textContent = benchmark.result
}
void openProject(0)

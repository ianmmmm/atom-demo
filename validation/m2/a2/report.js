const labels = {
  todo: '正常待办',
  compile: '编译错误',
  runtime: '运行错误',
  mount: '空白页面',
  interaction: '筛选逻辑错误',
  cancel: '主动取消',
  timeout: '超时终止',
}
const expected = {
  todo: '保留未勾选的第二条同名记录',
  compile: '类型检查拦截 TS2322',
  runtime: '检测到 React 渲染异常',
  mount: '组件挂载后无可操作内容',
  interaction: '识别出筛选留下的记录不正确',
  cancel: '中止运行并释放进程',
  timeout: '强制回收超时进程',
}
const el = (id) => document.getElementById(id)
function node(tag, text) {
  const e = document.createElement(tag)
  e.textContent = text
  return e
}
/** Update the read-only report while a fixed test batch is running. */
async function refresh() {
  try {
    const r = await fetch('/report')
    if (!r.ok) throw new Error('unavailable')
    const { reports, phase, maximum, metadata } = await r.json()
    const byName = new Map(reports.map((v) => [v.name, v]))
    const peak = Math.max(...reports.map((v) => v.trace.peakBytes || 0), 0)
    el('count').textContent = reports.filter((v) => v.verified).length + ' / 7'
    el('concurrency').textContent = maximum
    el('memory').textContent = peak ? Math.round(peak / 1048576) + ' MiB' : '—'
    el('info').textContent =
      'A2 · ' +
      { complete: '本轮检查已完成', running: '正在逐项检查', failed: '部分检查未通过' }[phase]
    el('when').textContent = '启动于 ' + new Date(metadata.started).toLocaleString('zh-CN')
    el('rows').replaceChildren()
    for (const [name, label] of Object.entries(labels)) {
      const item = byName.get(name)
      const trace = item?.trace
      const row = node('article', ''),
        body = node('div', '')
      const ok = item?.verified,
        active = item && phase === 'running'
      const info = ok ? expected[name] : (item?.result?.status ?? trace?.phase ?? '等待执行')
      body.append(node('b', label), node('small', info))
      const tag = node(
        'em',
        ok ? '符合预期' : ok === false ? '需检查' : active ? '执行中' : '未执行',
      )
      tag.dataset.state = ok ? 'ok' : ok === false ? 'bad' : 'pending'
      row.append(
        body,
        node('code', trace?.elapsedMs ? (trace.elapsedMs / 1000).toFixed(1) + ' s' : '—'),
        tag,
      )
      el('rows').append(row)
    }
    if (reports.some((r) => r.trace.sandbox === 'trusted-fixtures-only'))
      el('note').textContent =
        'Chromium 进程沙箱不可用。本轮仅运行固定可信样本，故障按预期拦截才算通过。'
    if (phase === 'running') setTimeout(refresh, 4000)
  } catch {
    el('info').textContent = '读取失败，请刷新重试。'
  }
}
void refresh()

import { useEffect, useRef, useState } from 'react'
import { api, problem } from './data.ts'

type Load = { client: string; style: string; binding: string; revision: number }
type Reply = { rows: unknown[]; revision: number }

/** A fresh opaque frame owns each draft view. Only the host can send authenticated requests. */
export function Preview({ project, id, csrf }: { project: string; id: string; csrf: string }) {
  const mount = useRef<HTMLDivElement>(null)
  const [attempt, retry] = useState(0)
  const [error, fail] = useState('')
  const [status, report] = useState('')
  useEffect(() => {
    let closed = false,
      busy = false
    const path = 'projects/' + project + '/snapshots/' + id + '/preview'
    const frame = document.createElement('iframe')
    const channel = new MessageChannel()
    const port = channel.port1
    let timer: ReturnType<typeof setTimeout>
    const close = () => {
      closed = true
      clearTimeout(timer)
      port.close()
      channel.port2.close()
      frame.onload = null
      frame.remove()
    }
    function stop(message: string) {
      if (closed) return
      close()
      fail(message)
    }
    async function start() {
      fail('')
      report('正在加载预览，首次唤醒可能需要约一分钟…')
      const bundle = await api<Load>(path, {}, csrf, 75000)
      if (closed) return
      const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce
      if (!nonce) return stop('当前页面无法安全加载预览，请刷新。')
      timer = setTimeout(() => stop('预览未能显示，请重新打开。'), 22000)
      port.onmessage = async ({ data }) => {
        if (closed) return
        if (data.error) return stop('应用渲染失败，请查看源码。')
        if (data.mounted) {
          clearTimeout(timer)
          if (!busy) report('已连接 · 数据修订 ' + bundle.revision)
          return
        }
        if (!Number.isSafeInteger(data.id)) return
        if (busy) return port.postMessage({ id: data.id, error: true })
        busy = true
        report('正在处理…')
        try {
          const reply = await api<Reply>(
            path,
            {
              action: data.action,
              binding: bundle.binding,
              revision: bundle.revision,
            },
            csrf,
          )
          if (closed) return
          bundle.revision = reply.revision
          port.postMessage({ id: data.id, value: reply.rows })
        } catch (e) {
          stop(problem(e))
        } finally {
          busy = false
        }
      }
      frame.title = '应用预览'
      frame.sandbox.add('allow-scripts')
      frame.onload = () => {
        frame.onload = null
        if (!closed) frame.contentWindow?.postMessage('init', '*', [channel.port2])
      }
      frame.srcdoc = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src 'none'; worker-src 'none'; form-action 'none'"><style nonce="${nonce}">${bundle.style}</style><div id="root"></div><script nonce="${nonce}" src="data:text/javascript;base64,${bundle.client}"></script></html>`
      mount.current?.append(frame)
    }
    void start().catch((e) => stop(problem(e)))
    return close
  }, [project, id, csrf, attempt])
  return (
    <>
      <div className="trial" ref={mount}>
        {error ? (
          <div className="empty" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <footer className="trial-status">
        <div role="status">{error ? '预览已停止' : status}</div>
        <button className="link" onClick={() => retry((n) => n + 1)}>
          重新打开
        </button>
      </footer>
      <footer>各草稿共用项目试用数据。服务重启或闲置 30 分钟后清空。</footer>
    </>
  )
}

import { useEffect, useRef, useState } from 'react'
import { api, problem } from './data.ts'

export type VersionControls = {
  version?: number
  head: number
  disabled: boolean
  changed: () => Promise<void>
}
type Load = {
  browserOnly?: boolean
  managed?: boolean
  cloudDraft?: boolean
  conflict?: boolean
  reactForms?: boolean
  mode?: 'current' | 'trial' | 'history'
  version?: number
  head?: number
  canAdopt?: boolean
  client: string
  style: string
  binding: string
  revision: number
}
type Reply = { rows: unknown[]; revision: number }

/** A fresh opaque frame owns each draft view. Only the host can send authenticated requests. */
export function Preview({
  project,
  id,
  csrf,
  controls,
}: {
  controls?: VersionControls
  project: string
  id: string
  csrf: string
}) {
  const [compact, setCompact] = useState(false)
  const mount = useRef<HTMLDivElement>(null)
  const [attempt, retry] = useState(0)
  const [error, fail] = useState('')
  const [status, report] = useState('')
  const [ready, enable] = useState<Load>()
  const [saving, save] = useState(false)
  const [includeDraft, setIncludeDraft] = useState(true)
  const [confirming, confirm] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const writeDialog = useRef<HTMLDialogElement>(null)
  const decision = useRef<((accepted: boolean) => void) | null>(null)
  const [change, setChange] = useState<string>()
  function decide(accepted: boolean) {
    decision.current?.(accepted)
    decision.current = null
    writeDialog.current?.close()
    setChange(undefined)
  }
  useEffect(() => {
    if (change) writeDialog.current?.showModal()
  }, [change])
  const path = 'projects/' + project + '/snapshots/' + id + '/preview'
  const restore = ready?.mode === 'history'
  const formal = ready?.mode === 'current'
  const dirty = !!ready?.cloudDraft && ready.revision > 0
  const carry = dirty && !ready?.conflict && includeDraft
  useEffect(() => {
    if (confirming) dialog.current?.showModal()
    else dialog.current?.close()
  }, [confirming])
  async function commit() {
    if (!ready || !controls || saving || controls.disabled) return
    confirm(false)
    save(true)
    report(
      ready.browserOnly ? '正在保存版本…' : restore ? '正在验证历史版本…' : '正在验证正式数据…',
    )
    try {
      await api(
        path,
        {
          binding: ready.binding,
          revision: ready.revision,
          operation: crypto.randomUUID(),
          promote: restore ? 'restore' : carry ? 'adoptWithData' : 'adopt',
        },
        csrf,
        75000,
      )
      await controls.changed()
    } catch (e) {
      fail(problem(e))
      enable(undefined)
    } finally {
      save(false)
    }
  }
  useEffect(() => {
    let closed = false,
      busy = false
    enable(undefined)
    confirm(false)
    setIncludeDraft(true)
    setChange(undefined)
    const frame = document.createElement('iframe')
    const channel = new MessageChannel()
    const port = channel.port1
    let timer: ReturnType<typeof setTimeout>
    const close = () => {
      closed = true
      decision.current?.(false)
      decision.current = null
      writeDialog.current?.close()
      clearTimeout(timer)
      port.close()
      channel.port2.close()
      frame.onload = null
      frame.remove()
    }
    function stop(message: string) {
      if (closed) return
      close()
      enable(undefined)
      fail(message)
    }
    async function start() {
      fail('')
      report('正在加载预览，首次唤醒可能需要约一分钟…')
      const bundle = await api<Load>(path, {}, csrf, 75000)
      if (closed) return
      if (controls && (bundle.head !== controls.head || bundle.version !== (controls.version ?? 0)))
        return stop('版本已更新，请刷新对话。')
      const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce
      if (!nonce) return stop('当前页面无法安全加载预览，请刷新。')
      timer = setTimeout(() => stop('预览未能显示，请重新打开。'), 75000)
      port.onmessage = async ({ data }) => {
        if (closed) return
        if (!data || typeof data !== 'object') return stop('应用消息无效。')
        if (data.error) return stop('应用渲染失败，请查看源码。')
        if (data.mounted) {
          clearTimeout(timer)
          if (!busy) {
            enable({ ...bundle })
            report(
              bundle.browserOnly
                ? '隔离预览 · 点击应用后可使用键盘'
                : (bundle.mode === 'current'
                    ? '云端数据 · 修订 '
                    : bundle.cloudDraft
                      ? bundle.conflict
                        ? '数据冲突 · 草稿修订 '
                        : '云端草稿 · 修订 '
                      : bundle.mode
                        ? '临时副本 · 修订 '
                        : '已连接 · 数据修订 ') + bundle.revision,
            )
          }
          return
        }
        if (bundle.browserOnly || !Number.isSafeInteger(data.id)) return
        if (busy) return port.postMessage({ id: data.id, error: true })
        if (!data.action || typeof data.action.type !== 'string') return stop('应用请求无效。')
        if (bundle.conflict && data.action.type !== 'list') {
          port.postMessage({ id: data.id, error: true })
          report('正式数据有冲突，当前草稿仅可查看。')
          return
        }
        busy = true
        if (data.action.type !== 'list') save(true)
        if (bundle.managed && bundle.mode === 'current' && data.action.type !== 'list') {
          // This dialog is owned by the trusted host. No frame message can confirm a mutation.
          let summary: string
          try {
            summary = JSON.stringify(data.action, null, 2)
            if (summary.length > 4096) return stop('应用请求过长。')
          } catch {
            return stop('应用请求无效。')
          }
          const accepted = await new Promise<boolean>((resolve) => {
            decision.current = resolve
            setChange(summary)
          })
          if (closed) return
          if (!accepted) {
            busy = false
            save(false)
            report('已取消，正式数据未改动。')
            port.postMessage({ id: data.id, error: true })
            return
          }
        }
        report(
          (bundle.mode === 'current' || bundle.cloudDraft) && data.action.type !== 'list'
            ? '正在保存到云端…'
            : '正在处理…',
        )
        try {
          const reply = await api<Reply>(
            path,
            {
              ...(controls ? { operation: crypto.randomUUID() } : {}),
              action: data.action,
              binding: bundle.binding,
              revision: bundle.revision,
            },
            csrf,
            75000,
          )
          if (closed) return
          bundle.revision = reply.revision
          if (bundle.cloudDraft && data.action.type !== 'list') {
            enable({ ...bundle })
            report('草稿数据已保存到云端 · 修订 ' + bundle.revision)
          }
          port.postMessage({ id: data.id, value: reply.rows })
        } catch (e) {
          stop(problem(e))
        } finally {
          if (!closed) save(false)
          busy = false
        }
      }
      frame.title = '应用预览'
      if (/<\/style/i.test(bundle.style) || !/^[a-zA-Z0-9+/]+=*$/.test(bundle.client))
        return stop('预览资源无效。')
      frame.sandbox.add('allow-scripts')
      // Native form validation and React onSubmit require form events. CSP still forbids all form destinations.
      if (bundle.reactForms || bundle.browserOnly) frame.sandbox.add('allow-forms')
      const preventNavigation =
        bundle.reactForms || bundle.browserOnly
          ? `<script nonce="${nonce}">window.addEventListener('submit',event=>event.preventDefault())</script>`
          : ''
      const monitor = bundle.browserOnly
        ? `<script nonce="${nonce}">
      (()=>{
        let port, failed=false;
        const error=()=>{failed=true;port?.postMessage({error:true})};
        addEventListener('error',error,true);
        addEventListener('unhandledrejection',error);
        addEventListener('message',event=>{
          if(event.source!==parent||event.data!=='init'||port)return;
          port=event.ports[0];
          const ready=()=>{if(failed)return error();if(document.getElementById('root')?.childNodes.length)port.postMessage({mounted:true});else setTimeout(ready,100)};
          ready()
        })
      })()</script>`
        : ''
      const csp =
        bundle.browserOnly || bundle.managed
          ? `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; connect-src 'none'; worker-src 'none'; frame-src 'none'`
          : "connect-src 'none'; worker-src 'none'; form-action 'none'"
      frame.onload = () => {
        frame.onload = null
        if (!closed) frame.contentWindow?.postMessage('init', '*', [channel.port2])
      }
      frame.srcdoc = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style nonce="${nonce}">${bundle.style}</style><div id="root"></div>${preventNavigation}${monitor}<script nonce="${nonce}" src="data:text/javascript;base64,${bundle.client}"></script></html>`
      mount.current?.append(frame)
    }
    void start().catch((e) => stop(problem(e)))
    return close
  }, [project, id, csrf, attempt])
  return (
    <>
      {controls && (
        <section className={'modebar ' + (formal ? 'formal' : '')}>
          <div>
            <strong>
              {formal
                ? 'V' + ready.version + ' · 正式使用'
                : restore
                  ? 'V' + ready.version + ' · 历史预览'
                  : ready
                    ? '草稿试用'
                    : '工作台预览'}
            </strong>
            <small>
              {ready?.browserOnly
                ? '仅保存代码，刷新后应用内状态重置。'
                : ready?.cloudDraft
                  ? ready.conflict
                    ? '正式数据已变更，存在冲突。草稿暂时只读。'
                    : '数据自动保存到云端草稿，刷新和继续修改后保留。'
                  : formal
                    ? ready?.managed
                      ? '确认后写入云端'
                      : '操作自动保存到云端'
                    : ready
                      ? '临时副本，操作不会保存或影响正式数据。'
                      : error
                        ? '请重新打开或查看源码。'
                        : '请等待数据加载完成。'}
            </small>
          </div>
          {!error && (restore || ready?.canAdopt) && (
            <button disabled={saving || controls.disabled} onClick={() => confirm(true)}>
              {restore ? '恢复到此版本' : '采用为 V' + (controls.head + 1)}
            </button>
          )}
          <dialog ref={writeDialog} onCancel={() => decide(false)} aria-labelledby="write-title">
            <h3 id="write-title">允许应用修改正式数据吗？</h3>
            <p>请核对本次操作。若并非你发起，请取消。</p>
            <pre className="write-payload">{change}</pre>
            <div>
              <button onClick={() => decide(false)}>取消写入</button>
              <button onClick={() => decide(true)}>确认写入</button>
            </div>
          </dialog>
          <dialog ref={dialog} onCancel={() => confirm(false)} aria-labelledby="version-title">
            <h3 id="version-title">
              {restore
                ? '要恢复到 V' + ready?.version + ' 吗？'
                : '要采用为 V' + (controls.head + 1) + ' 吗？'}
            </h3>
            <p>
              {restore
                ? '将新增 V' +
                  (controls.head + 1) +
                  '，保留此后的全部版本。后续修改将基于恢复后的代码。'
                : ready?.browserOnly
                  ? '将当前草稿保存为正式代码版本。'
                  : ready?.managed
                    ? '采用后，修改正式数据时需要你确认。'
                    : '采用后，正式使用中的改动会自动保存到云端。'}
            </p>
            {dirty && !ready?.conflict && (
              <label className="draft-choice">
                <input
                  type="checkbox"
                  checked={includeDraft}
                  onChange={(event) => setIncludeDraft(event.target.checked)}
                />
                同时采用云端草稿数据
              </label>
            )}
            <p>
              {ready?.browserOnly
                ? '应用将重新加载，当前预览中的操作不会带入。'
                : ready?.conflict
                  ? '草稿与正式数据有冲突。本次只能采用代码，草稿改动不会带入。'
                  : ready?.cloudDraft
                    ? carry
                      ? '草稿中新增和修改的记录将写入正式数据。'
                      : dirty
                        ? '仅采用代码，草稿中的改动不会带入正式数据。'
                        : '保留最新的正式数据。'
                    : '保留最新正式数据，当前试用改动不会带入。'}
            </p>
            <div>
              <button onClick={() => confirm(false)}>取消</button>
              <button disabled={saving || controls.disabled} onClick={() => void commit()}>
                {restore ? '确认恢复' : '确认采用'}
              </button>
            </div>
          </dialog>
        </section>
      )}
      <div
        className={compact ? 'trial compact' : 'trial'}
        ref={mount}
        hidden={!!error}
        aria-busy={saving}
      ></div>
      {error && (
        <div className="empty" role="alert">
          {error}
        </div>
      )}
      <footer className="trial-status">
        <div role="status">{error ? '预览已停止' : status}</div>
        {controls && !error && (
          <button
            type="button"
            className="link preview-width"
            aria-pressed={compact}
            onClick={() => setCompact((prev) => !prev)}
          >
            {compact ? '自适应宽度' : '窄屏预览 · 390 px'}
          </button>
        )}
        <button className="link" disabled={saving} onClick={() => retry((n) => n + 1)}>
          重新打开
        </button>
      </footer>
      {!controls && <footer>各草稿共用项目试用数据。服务重启或闲置 30 分钟后清空。</footer>}
    </>
  )
}

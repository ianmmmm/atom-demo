const frame = document.querySelector('iframe')
const channel = new MessageChannel()
channel.port1.onmessage = async ({ data }) => {
  const { id, action } = data
  try {
    const response = await fetch('/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(action),
    })
    if (!response.ok) throw new Error('API')
    channel.port1.postMessage({ id, rows: await response.json() })
  } catch {
    channel.port1.postMessage({ id, error: true })
  }
}
frame.addEventListener(
  'load',
  () => frame.contentWindow.postMessage('init', '*', [channel.port2]),
  { once: true },
)
frame.src = '/frame'

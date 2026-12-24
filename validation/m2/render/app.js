// @ts-check
/** @type {HTMLFormElement} */
const form = document.querySelector('form')
const button = document.querySelector('button')
const panel = document.querySelector('article')
const caption = document.getElementById('caption')
const output = document.querySelector('output')
const detail = document.getElementById('detail')
/** @param {number} cents Integer cents. @returns {string} Yuan for display. */
const money = cents => '¥ ' + (cents / 100).toFixed(2)

/** Ask the remote service to calculate one split and replace any stale result.
 * @returns {Promise<void>} Updates this form in place.
 */
async function calculate() {
  if (button.disabled) return
  const total = /** @type {HTMLInputElement} */ (document.getElementById('total')).value.trim()
  const people = /** @type {HTMLInputElement} */ (document.getElementById('people')).value.trim()
  button.disabled = true
  form.querySelectorAll('input').forEach(field => { field.readOnly = true })
  panel.classList.remove('error')
  caption.textContent = '正在请求云端服务'
  output.textContent = '—'
  detail.textContent = ''
  try {
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(total)) throw new RangeError()
    const totalCents = String(Math.round(Number(total) * 100))
    const response = await fetch('/api/split?' + new URLSearchParams({totalCents, people}), {
      signal: AbortSignal.timeout(12000)
    })
    if (response.status === 400) throw new RangeError()
    if (!response.ok) throw new Error('HTTP')
    const { eachCents, extraPeople } = await response.json()
    if (!Number.isInteger(eachCents) || !Number.isInteger(extraPeople)) throw new Error('FORMAT')
    caption.textContent = extraPeople ? '每人基础金额' : '每人应付'
    output.textContent = money(eachCents)
    detail.textContent = extraPeople ? '其中 ' + extraPeople + ' 人支付 ' + money(eachCents + 1) : ''
  } catch (error) {
    panel.classList.add('error')
    caption.textContent = '未完成计算'
    output.textContent = error instanceof RangeError
      ? '金额需大于零，人数需为 1 至 9999 的整数'
      : '云端服务暂不可用，请重试'
  } finally {
    form.querySelectorAll('input').forEach(field => { field.readOnly = false })
    button.disabled = false
  }
}
form.addEventListener('submit', event => {
  event.preventDefault()
  void calculate()
})
void calculate()

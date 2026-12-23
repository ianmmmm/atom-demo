/** Finite, reviewed offline fixtures. Never interpolate user input into JS. */
const separator = '\n/* Atom offline sample */\n'
export const actions = [
  '显示未完成数量',
  '按标题搜索',
  '再显示已完成数量',
  '增加 10% 服务费开关',
  '把服务费改为 15%',
] as const
type Edit = (typeof actions)[number]
const baseline = (code: string) => code.split(separator)[0]!
export const sourceOf = baseline
const isSplit = (code: string) => code.includes('id="amount"')
const available = (code: string) => code.includes('id="title"')
function controls(remaining: boolean, search: boolean, completed: boolean) {
  return (
    separator +
    `{
const bar=document.createElement('section')
bar.innerHTML='<label style="display:flex;gap:6px;align-items:center"><input id="only" type="checkbox">只显示未完成</label>${search ? '<input type="search" id="search" placeholder="按标题搜索">' : ''}${remaining ? '<span id="remaining"></span> ' : ''}${completed ? '<span id="completed"></span>' : ''}'
list.before(bar)
const only=bar.querySelector('#only'), search=bar.querySelector('#search')
function filterRows(){
 const rows=[...list.children]
 const query=search?.value.trim().toLowerCase()||''
 let n=0
 for(const row of rows){
   const checked=row.querySelector('input').checked
   if(checked)n++
   row.style.display=(!only.checked||!checked)&&row.querySelector('span').textContent.toLowerCase().includes(query)?'':'none'
 }
 ${remaining ? "bar.querySelector('#remaining').textContent='未完成 '+(rows.length-n)" : ''}
 ${completed ? "bar.querySelector('#completed').textContent='已完成 '+n" : ''}
}
new MutationObserver(filterRows).observe(list,{childList:true})
root.addEventListener('input',filterRows)
filterRows()
}`
  )
}
function fee(percent: 10 | 15) {
  return (
    separator +
    `{
 const label=document.createElement('label')
 label.style.cssText='display:flex;align-items:center;gap:6px;margin-bottom:14px'
 label.innerHTML='<input type="checkbox" id="fee"> 加收 ${percent}% 服务费'
 calc.before(label)
 calc.addEventListener('click',()=>{
  if(label.firstChild.checked && Number(people.value)>0)
    result.textContent=(Number(amount.value)*(100+${percent})/100/Number(people.value)).toFixed(2)
 })
}`
  )
}
export const initialSample = (code: string) =>
  available(code) ? code + controls(false, false, false) : code
export function optionsFor(code: string): Edit[] {
  if (isSplit(code))
    return code.includes('id="fee"') ? (code.includes('15% 服务费') ? [] : [actions[4]]) : [actions[3]]
  if (!available(code)) return []
  return [actions[0], actions[1], actions[2]].filter(
    (_, i) => !code.includes('id="' + ['remaining', 'search', 'completed'][i] + '"'),
  )
}

/** Reproduce only known fixture transitions from the exact submitted source. */
export function sampleEdit(code: string, goal: string): string | undefined {
  const action = optionsFor(code).find((x) => x === goal.trim())
  if (!action) return
  if (isSplit(code)) return baseline(code) + fee(action === actions[3] ? 10 : 15)
  return (
    baseline(code) +
    controls(
      action === actions[0] || code.includes('id="remaining"'),
      action === actions[1] || code.includes('id="search"'),
      action === actions[2] || code.includes('id="completed"'),
    )
  )
}
/** Compare the entire sample, including the suffix, before treating it as a reviewed variant. */
export function exactVariant(code: string): boolean {
  const source = baseline(code)
  if (code === source) return true
  if (isSplit(source)) return code === source + fee(10) || code === source + fee(15)
  return (
    available(source) &&
    code ===
      source +
        controls(
          code.includes('id="remaining"'),
          code.includes('id="search"'),
          code.includes('id="completed"'),
        )
  )
}

/** The second fee example explicitly replaces the first one. */
export function sampleRequirements(previous: string[], goal: string) {
  return [...previous.filter((x) => !(goal === actions[4] && x === actions[3])), goal]
}

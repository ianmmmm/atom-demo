export type Line = { old?: number; next?: number; text: string; mark: '+' | '-' | ' ' }

/** Compare exact lines with bounded LCS memory. Very large changed regions use delete/insert blocks. */
export function compare(before: string | undefined, after: string | undefined): Line[] {
  const lines = (s?: string) => s?.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? []
  const a = lines(before),
    b = lines(after)
  const rows: Line[] = []
  let i = 0,
    j = 0,
    m = a.length,
    n = b.length
  const same = () => rows.push({ old: i + 1, next: ++j, text: a[i++]!, mark: ' ' })
  while (i < m && j < n && a[i] === b[j]) same()
  while (m > i && n > j && a[m - 1] === b[n - 1]) {
    m--
    n--
  }
  const x = i,
    y = j,
    w = n - y + 1
  const size = (m - x + 1) * w
  const dp = size <= 1000000 ? new Uint32Array(size) : null
  if (dp) {
    for (let r = m - 1; r >= x; r--)
      for (let s = n - 1; s >= y; s--) {
        const k = (r - x) * w + s - y
        dp[k] = a[r] === b[s] ? dp[k + w + 1]! + 1 : Math.max(dp[k + 1]!, dp[k + w]!)
      }
  }
  while (i < m || j < n) {
    const k = (i - x) * w + j - y
    if (i < m && j < n && a[i] === b[j]) same()
    else if (i < m && (j === n || !dp || dp[k + w]! >= dp[k + 1]!))
      rows.push({ old: i + 1, text: a[i++]!, mark: '-' })
    else rows.push({ next: j + 1, text: b[j++]!, mark: '+' })
  }
  while (i < a.length) same()
  return rows
}

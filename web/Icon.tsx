const paths = {
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  cloud: 'M5 17a4 4 0 0 1 0-8 7 7 0 0 1 13-1 5 5 0 0 1 1 10H6',
  device: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M8 21h8m-4 0v-4',
  safety: 'M12 2 3 6v6c0 5 5 8 9 10 4-2 9-5 9-10V6zM8 12l3 3 5-6',
  calc: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2M9 7h6M9 12h.1M15 12h.1M9 17h.1M15 17h.1',
  list: 'm2 6 2 2 4-5m-6 14 2 2 4-5m3-8h11m-11 11h11',
  check: 'm4 12 5 5L20 6',
  right: 'm9 6 6 6-6 6',
  refresh: 'M21 10A9 9 0 1 0 19 18M21 4v6h-6',
  screen: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M2 9h20M6 6.5h.1',
  code: 'M7 7 2 12l5 5m10-10 5 5-5 5M14 4l-4 16',
  stop: 'M6 6h12v12H6z',
  alert: 'M12 2a10 10 0 1 1 0 20 10 10 0 1 1 0-20M12 7v6m0 4v.2',
  quiz: 'M12 2a10 10 0 1 1 0 20 10 10 0 1 1 0-20M9 9a3 3 0 1 1 4 2.8q-1 .4-1 2.2m0 3v.2',
  doc: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h6',
} as const
export type SymbolName = keyof typeof paths
export function Icon({ name }: { name: SymbolName }) {
  return (
    <svg className="icon" aria-hidden="true" viewBox="0 0 24 24">
      <path d={paths[name]} />
    </svg>
  )
}

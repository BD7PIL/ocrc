import { resolveManagedPaths } from '../../../src/core/instance-config.js'

/**
 * Synthetic /proc transcript fixture (same wire-protocol lines as the emitter)
 * — shared by the binding decider and the binding runner tests. Paths always
 * use real absolute path shapes (that is what /proc cmdline carries).
 */

export const HOME = '/home/u'
export const ENGINE_PIN = `${HOME}/ocrc/remote/engine/opencode`
export const APP_VERSION = '2.11.0'
export const INSTANCE_PORT = 2610

export function managedFor(home = HOME, enginePath = ENGINE_PIN) {
  const m = resolveManagedPaths({ appVersion: APP_VERSION, home, enginePath })
  if (!m) throw new Error('fixture: managed layout unresolved')
  return m
}

export interface TranscriptOpts {
  app?: { pid?: number; start?: number; uid?: number; ppid?: number; args?: string[]; exe?: string | null; bin?: string | null; listen?: string[] } | null
  serve?: { pid?: number; start?: number; uid?: number; args?: string[]; bin?: string | null; omit?: boolean } | null
  serve2?: { pid: number; start?: number } | null
  engines?: Array<{ pid?: number; start?: number; uid?: number; ppid?: number; args?: string[]; listen?: string[] }>
  socks?: Array<{ inode: string; addr?: string; port: number }>
  chains?: Array<{ of: number; rows: Array<[number, number, number]> }>
  home?: string
  selfUid?: number
  appPort?: number
  enginePort?: number
}

export const GOOD_SOCKS = (appPort = INSTANCE_PORT, enginePort = 40960): Array<{ inode: string; addr?: string; port: number }> => [
  { inode: '900001', port: appPort },
  { inode: '900002', port: enginePort },
]

/** Render the synthetic transcript. Default shape = fully healthy managed chain (unique serve, engine a descendant of the app, holding loopback listeners). */
export function makeTranscript(o: TranscriptOpts = {}): string {
  const home = o.home ?? HOME
  const p = managedFor(home)
  const enginePin = ENGINE_PIN
  const appPort = o.appPort ?? INSTANCE_PORT
  const enginePort = o.enginePort ?? 40960
  const b64 = (v: unknown) => Buffer.from(String(v), 'utf8').toString('base64')
  // Port hex uses the same rule as the real emitter: 4 hex digits, zero-padded (/proc/net/tcp address column is always %04X).
  const hex4 = (p: number): string => p.toString(16).toUpperCase().padStart(4, '0')
  const lines: string[] = ['LOCBEGIN', `HOME ${home}`, `SELFUID ${o.selfUid ?? 1000}`, `APPPORT ${appPort} ${hex4(appPort)}`]
  for (const s of o.socks ?? GOOD_SOCKS(appPort, enginePort)) lines.push(`SOCK ${s.inode} ${s.addr ?? '0100007F'}:${hex4(s.port)}`)
  const node = p.runtimeNode
  const cli = p.cliJs
  const appArgs = o.app === null ? [] : (o.app?.args ?? [node, `${p.appPrefix}/lib/node_modules/@openchamber/web/server/index.js`, '--port', String(appPort), '-'])
  const serveArgs = [node, cli, 'serve', '--hostname', '127.0.0.1', '--port', String(appPort)]
  if (o.app !== null) {
    const a = o.app ?? {}
    lines.push(`CAND app pid=${a.pid ?? 2000} start=${a.start ?? 1000} uid=${a.uid ?? 1000} ppid=${a.ppid ?? 1500} listen=${a.listen === undefined ? '900001' : a.listen.length ? a.listen.join(',') : '-'} args=${b64(appArgs.join('\n'))} exe=${a.exe === null ? '-' : b64(a.exe ?? node)} bin=${a.bin === null ? '-' : b64(a.bin ?? enginePin)}`)
  }
  if (o.serve !== null && !o.serve?.omit) {
    const s = o.serve ?? {}
    lines.push(`CAND serve pid=${s.pid ?? 1500} start=${s.start ?? 900} uid=${s.uid ?? 1000} ppid=1400 listen=- args=${b64((s.args ?? serveArgs).join('\n'))} exe=${b64(node)} bin=${s.bin === null ? '-' : b64(s.bin ?? enginePin)}`)
  }
  if (o.serve2) {
    lines.push(`CAND serve pid=${o.serve2.pid} start=${o.serve2.start ?? 901} uid=1000 ppid=1400 listen=- args=${b64(serveArgs.join('\n'))} exe=${b64(node)} bin=${b64(enginePin)}`)
  }
  for (const e of o.engines ?? [{ pid: 3000 }]) {
    const listenTok = e.listen === undefined ? '900002' : e.listen.length ? e.listen.join(',') : '-'
    lines.push(`CAND engine pid=${e.pid ?? 3000} start=${e.start ?? 1100} uid=${e.uid ?? 1000} ppid=${e.ppid ?? 2000} listen=${listenTok} args=${b64((e.args ?? [enginePin, 'serve', '--port', String(enginePort)]).join('\n'))} exe=${b64(enginePin)} bin=${b64(enginePin)}`)
  }
  const chains = o.chains ?? (o.app === null ? [] : [
    { of: o.app?.pid ?? 2000, rows: [[o.app?.pid ?? 2000, o.app?.ppid ?? 1500, o.app?.start ?? 1000], [o.app?.ppid ?? 1500, 1400, o.serve?.start ?? 900], [1400, 1, 5]] as Array<[number, number, number]> },
    ...(o.engines ?? [{ pid: 3000, ppid: o.app?.pid ?? 2000 }]).map((e) => ({
      of: e.pid ?? 3000,
      rows: [
        [e.pid ?? 3000, e.ppid ?? o.app?.pid ?? 2000, e.start ?? 1100],
        [e.ppid ?? o.app?.pid ?? 2000, o.app?.ppid ?? 1500, o.app?.start ?? 1000],
        [o.app?.ppid ?? 1500, 1400, o.serve?.start ?? 900],
      ] as Array<[number, number, number]>,
    })),
  ])
  for (const c of chains) for (const [pid, ppid, start] of c.rows) lines.push(`CHAIN of=${c.of} pid=${pid} ppid=${ppid} start=${start}`)
  lines.push('LOCEND')
  return lines.join('\n')
}

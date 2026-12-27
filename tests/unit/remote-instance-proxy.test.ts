import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createInstanceProxy, isLocalTarget, isTargetAllowed, parseAbsoluteUrlTarget, parseConnectTarget, type InstanceProxy,
} from '../../src/core/remote-instance-proxy.js'

/**
 * The control-side egress relay. The three things tested here all fail silently
 * when wrong:
 *   · parsing (a malformed CONNECT target → the peer gets a 400 and model calls
 *     fail inexplicably);
 *   · refusing local targets (without this, the reverse tunnel becomes a door
 *     into the control side's loopback);
 *   · logging every egress connection (without it, "the request succeeded"
 *     cannot distinguish our relay from the peer's own egress).
 */

describe('CONNECT target parsing', () => {
  it('accepts the standard request line, including the bracketed IPv6 form', () => {
    expect(parseConnectTarget('CONNECT api.anthropic.com:443 HTTP/1.1')).toEqual({ host: 'api.anthropic.com', port: 443 })
    expect(parseConnectTarget('CONNECT [2001:db8::1]:8443 HTTP/1.1')).toEqual({ host: '2001:db8::1', port: 8443 })
    expect(parseConnectTarget('CONNECT host:443 HTTP/1.0')).toEqual({ host: 'host', port: 443 })
    expect(parseConnectTarget('  CONNECT host:443 HTTP/1.1  ')).toEqual({ host: 'host', port: 443 })
  })

  it('malformed request lines are always undefined (prefer a 400 over connecting to the wrong place)', () => {
    expect(parseConnectTarget('GET /x HTTP/1.1')).toBeUndefined()
    expect(parseConnectTarget('CONNECT host HTTP/1.1')).toBeUndefined()
    expect(parseConnectTarget('CONNECT host:0 HTTP/1.1')).toBeUndefined()
    expect(parseConnectTarget('CONNECT host:99999 HTTP/1.1')).toBeUndefined()
    expect(parseConnectTarget('')).toBeUndefined()
  })

  it('absolute-form URLs (the plain-HTTP proxy path) accept only http:', () => {
    expect(parseAbsoluteUrlTarget('http://example.com/a?b=1')).toEqual({ host: 'example.com', port: 80 })
    expect(parseAbsoluteUrlTarget('http://example.com:8080/a')).toEqual({ host: 'example.com', port: 8080 })
    expect(parseAbsoluteUrlTarget('https://example.com/a')).toBeUndefined()
    expect(parseAbsoluteUrlTarget('/relative')).toBeUndefined()
  })

  it('local targets are recognized (the reverse tunnel is not a door into the control side\'s loopback)', () => {
    expect(isLocalTarget('127.0.0.1')).toBe(true)
    expect(isLocalTarget('127.1.2.3')).toBe(true)
    expect(isLocalTarget('localhost')).toBe(true)
    expect(isLocalTarget('LOCALHOST')).toBe(true)
    expect(isLocalTarget('::1')).toBe(true)
    expect(isLocalTarget('[::1]')).toBe(true)
    expect(isLocalTarget('0.0.0.0')).toBe(true)
    expect(isLocalTarget('192.0.2.10')).toBe(false)
    expect(isLocalTarget('api.anthropic.com')).toBe(false)
  })

  it('the loopback verdict normalizes spellings first — old tricks do not get past it (IPv4 shorthand / hex / decimal / IPv4-mapped IPv6 / trailing dot)', () => {
    // IPv4 shorthand and radix tricks, all landing on 127.0.0.1.
    expect(isLocalTarget('127.1')).toBe(true)
    expect(isLocalTarget('127.0.1')).toBe(true)
    expect(isLocalTarget('0x7f000001')).toBe(true)
    expect(isLocalTarget('0177.0.0.01')).toBe(true)
    expect(isLocalTarget('2130706433')).toBe(true)
    // IPv4-mapped / fully written IPv6 loopback.
    expect(isLocalTarget('[::ffff:127.0.0.1]')).toBe(true)
    expect(isLocalTarget('[0:0:0:0:0:0:0:1]')).toBe(true)
    expect(isLocalTarget('::127.0.0.1')).toBe(true)
    expect(isLocalTarget('[::0:1]')).toBe(true)
    // Trailing dot and case.
    expect(isLocalTarget('localhost.')).toBe(true)
    expect(isLocalTarget('127.0.0.1.')).toBe(true)
    expect(isLocalTarget('  127.0.0.1  ')).toBe(true)
    // An invalid IPv4 is treated conservatively too (the prefix is still 127.).
    expect(isLocalTarget('127.0.0.256')).toBe(true)
  })

  it('negative cases: non-loopback targets must not be hit by mistake (otherwise the egress relay refuses the public internet too)', () => {
    expect(isLocalTarget('192.0.2.10')).toBe(false)
    expect(isLocalTarget('128.0.0.1')).toBe(false)
    expect(isLocalTarget('100.64.0.1')).toBe(false) // CGNAT is not loopback
    expect(isLocalTarget('169.254.169.254')).toBe(false) // link-local is not loopback
    expect(isLocalTarget('::2')).toBe(false)
    expect(isLocalTarget('[fe80::1]')).toBe(false)
    expect(isLocalTarget('[::ffff:192.0.2.10]')).toBe(false) // a mapped public address is not loopback
    expect(isLocalTarget('example.com')).toBe(false)
    expect(isLocalTarget('localhost.evil.example')).toBe(false) // an impostor domain gets no .localhost semantics
  })

  it('the allow list: empty = unrestricted; otherwise only dot-boundary suffixes match (case-insensitive)', () => {
    expect(isTargetAllowed('anything.example', [])).toBe(true)
    expect(isTargetAllowed('anything.example', undefined)).toBe(true)
    // exact and subdomain
    expect(isTargetAllowed('api.deepseek.com', ['deepseek.com'])).toBe(true)
    expect(isTargetAllowed('deepseek.com', ['deepseek.com'])).toBe(true)
    expect(isTargetAllowed('API.DeepSeek.com', ['deepseek.com'])).toBe(true)
    // dot boundary: `notexample.com` must not pass as `example.com`
    expect(isTargetAllowed('notexample.com', ['example.com'])).toBe(false)
    expect(isTargetAllowed('evil-deepseek.com', ['deepseek.com'])).toBe(false)
    // a subdomain entry matches only itself
    expect(isTargetAllowed('other.deepseek.com', ['api.deepseek.com'])).toBe(false)
    // surrounding whitespace and a trailing dot are ignored
    expect(isTargetAllowed('api.openai.com.', [' OpenAI.com '])).toBe(true)
    expect(isTargetAllowed('x.com', ['  '])).toBe(true) // all-empty entries = unrestricted
  })
})

describe('relay live run (loopback target only, never touching the outside)', () => {
  let proxy: InstanceProxy | undefined
  let origin: http.Server | undefined
  let originPort = 0

  afterEach(async () => {
    await proxy?.close()
    proxy = undefined
    if (origin) await new Promise<void>((r) => origin!.close(() => r()))
    origin = undefined
  })

  async function startOrigin(): Promise<number> {
    origin = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`origin saw ${req.url}`)
    })
    await new Promise<void>((r) => origin!.listen(0, '127.0.0.1', () => r()))
    const addr = origin!.address()
    if (!addr || typeof addr === 'string') throw new Error('no port')
    originPort = addr.port
    return originPort
  }

  it('the CONNECT tunnel works and the target is logged (the log entry is the evidence)', async () => {
    const target = await startOrigin()
    proxy = await createInstanceProxy({ port: 0, allowLocal: true })
    const seen: string[] = []
    proxy.connects.length = 0

    const body = await new Promise<string>((resolve, reject) => {
      const raw = net.connect(proxy!.port, '127.0.0.1', () => {
        raw.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\n\r\n`)
      })
      let buf = ''
      raw.on('data', (d) => {
        buf += d.toString()
        if (!buf.includes('origin saw')) {
          if (buf.includes('\r\n\r\n')) raw.write('GET /probe HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
          return
        }
        raw.end()
        resolve(buf)
      })
      raw.on('error', reject)
      raw.setTimeout(5_000, () => reject(new Error('timeout')))
    })
    expect(body).toContain('200 Connection Established')
    expect(body).toContain('origin saw /probe')
    expect(proxy.connects).toEqual([{ host: '127.0.0.1', port: target }])
    seen.push('ok')
    expect(seen).toHaveLength(1)
  })

  it('local targets are refused by default: a 403 that is not logged as egress', async () => {
    const target = await startOrigin()
    proxy = await createInstanceProxy({ port: 0 })
    proxy.connects.length = 0
    const head = await new Promise<string>((resolve, reject) => {
      const raw = net.connect(proxy!.port, '127.0.0.1', () => {
        raw.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\n\r\n`)
      })
      let buf = ''
      raw.on('data', (d) => { buf += d.toString() })
      raw.on('close', () => resolve(buf))
      raw.on('error', reject)
      raw.setTimeout(5_000, () => reject(new Error('timeout')))
    })
    expect(head).toContain('403')
    expect(proxy.connects).toEqual([])
  })

  it('allow-list refusal: CONNECT gets its 403 before any dial, and it is not logged as egress', async () => {
    proxy = await createInstanceProxy({ port: 0, allow: ['allowed.example'] })
    proxy.connects.length = 0
    const head = await new Promise<string>((resolve, reject) => {
      const raw = net.connect(proxy!.port, '127.0.0.1', () => {
        // The target name need not resolve: the refusal happens before net.connect.
        raw.write('CONNECT blocked.example:443 HTTP/1.1\r\n\r\n')
      })
      let buf = ''
      raw.on('data', (d) => { buf += d.toString() })
      raw.on('close', () => resolve(buf))
      raw.on('error', reject)
      raw.setTimeout(5_000, () => reject(new Error('timeout')))
    })
    expect(head).toContain('403')
    expect(proxy.connects).toEqual([])
  })

  it('the allow-list pass branch: a listed target tunnels as usual (not "an allow list blocks everything")', async () => {
    const target = await startOrigin()
    proxy = await createInstanceProxy({ port: 0, allow: ['127.0.0.1'], allowLocal: true })
    proxy.connects.length = 0
    const body = await new Promise<string>((resolve, reject) => {
      const raw = net.connect(proxy!.port, '127.0.0.1', () => {
        raw.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\n\r\n`)
      })
      let buf = ''
      raw.on('data', (d) => {
        buf += d.toString()
        if (!buf.includes('origin saw')) {
          if (buf.includes('\r\n\r\n')) raw.write('GET /allowed HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
          return
        }
        raw.end()
        resolve(buf)
      })
      raw.on('error', reject)
      raw.setTimeout(5_000, () => reject(new Error('timeout')))
    })
    expect(body).toContain('200 Connection Established')
    expect(body).toContain('origin saw /allowed')
    expect(proxy.connects).toEqual([{ host: '127.0.0.1', port: target }])
  })

  it('the plain-HTTP proxy path: absolute-form URLs are forwarded', async () => {
    const target = await startOrigin()
    proxy = await createInstanceProxy({ port: 0, allowLocal: true })
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: proxy!.port, method: 'GET', path: `http://127.0.0.1:${target}/plain`, headers: { host: `127.0.0.1:${target}` } },
        (res) => {
          let b = ''
          res.on('data', (d) => { b += d.toString() })
          res.on('end', () => resolve(b))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(body).toContain('origin saw /plain')
    expect(proxy.connects.some((t) => t.port === target)).toBe(true)
  })

  it('a plain request without an absolute-form URL → 400 (we are not a transparent proxy)', async () => {
    proxy = await createInstanceProxy({ port: 0, allowLocal: true })
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy!.port, method: 'GET', path: '/bare' }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(400)
  })
})

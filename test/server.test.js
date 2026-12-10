import { describe, it, expect, vi, afterEach } from 'vitest'
import request from 'supertest'
import { WebSocket } from 'ws'
import { createServer } from '../src/server.js'

describe('createServer', () => {
  it('serves the dashboard shell at /', async () => {
    const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn())
    const res = await request(app).get('/')
    expect(res.status).toBe(200)
    expect(res.text).toContain('<html')
  })

  it('mounts the chat completions route', async () => {
    const spawnFn = vi.fn(() => ({ write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }))
    const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, spawnFn)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).not.toBe(404)
  })

  it('reports no plan-usage reading at /api/limits before any turn has run', async () => {
    const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn())
    const res = await request(app).get('/api/limits')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ rate_limit: null })
  })

  describe('API errors are always the OpenAI JSON error shape, never an HTML page', () => {
    const make = (extra = {}) => createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, ...extra }, vi.fn()).app

    it('answers an unknown /v1 endpoint with a JSON 404', async () => {
      const res = await request(make()).post('/v1/embeddings').send({ model: 'x', input: 'hi' })
      expect(res.status).toBe(404)
      expect(res.headers['content-type']).toMatch(/application\/json/)
      expect(res.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', code: 'unknown_url', param: null }))
    })

    it('answers a body that is not valid JSON with a JSON 400 and no stack trace', async () => {
      const res = await request(make()).post('/v1/chat/completions').set('Content-Type', 'application/json').send('{bad')
      expect(res.status).toBe(400)
      expect(res.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', code: 'invalid_json' }))
      expect(res.text).not.toMatch(/node_modules|at JSON\.parse/)
    })

    it('answers a body over the configured limit with a JSON 413 naming the limit', async () => {
      const res = await request(make({ bodyLimit: '1kb' })).post('/v1/chat/completions')
        .send({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] })
      expect(res.status).toBe(413)
      expect(res.body.error.code).toBe('request_too_large')
      expect(res.body.error.message).toContain('1kb')
    })

    it('accepts a body well past Express\'s own 100kb default', async () => {
      const res = await request(make()).post('/v1/chat/completions')
        .send({ sessionId: 's1', projectPath: '/definitely/not/a/dir', messages: [{ role: 'user', content: 'x'.repeat(300_000) }] })
      // Reached the route's own validation (a bad projectPath), not the body-size guard.
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_project_path')
    })

    it('leaves non-API paths to the static file handler\'s own 404', async () => {
      const res = await request(make()).get('/nope.html')
      expect(res.status).toBe(404)
      expect(res.headers['content-type']).not.toMatch(/application\/json/)
    })
  })

  describe('Cross-origin / DNS-rebinding protection on HTTP routes', () => {
    it('rejects a request whose Host header is not a loopback hostname, even without Origin', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn())
      const res = await request(app).get('/').set('Host', 'evil.example')
      expect(res.status).toBe(403)
    })

    it('rejects a request whose Host is loopback but whose Origin is not (cross-site POST)', async () => {
      const spawnFn = vi.fn(() => ({ write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }))
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, spawnFn)
      const res = await request(app).post('/v1/chat/completions')
        .set('Origin', 'http://evil.example')
        .send({ sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }] })
      expect(res.status).toBe(403)
    })

    it('allows a request with a loopback Host and no Origin (non-browser client)', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn())
      const res = await request(app).get('/')
      expect(res.status).toBe(200)
    })

    it('allows a request with a loopback Host and a loopback Origin', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn())
      const res = await request(app).get('/').set('Origin', 'http://127.0.0.1:3000')
      expect(res.status).toBe(200)
    })

    it('rejects a non-loopback Host when trustedHosts is empty (default)', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, trustedHosts: [] }, vi.fn())
      const res = await request(app).get('/').set('Host', 'litellm:4000')
      expect(res.status).toBe(403)
    })

    it('allows a Host explicitly named in trustedHosts (port is ignored, same as loopback)', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, trustedHosts: ['litellm'] }, vi.fn())
      const res = await request(app).get('/').set('Host', 'litellm:4000')
      expect(res.status).toBe(200)
    })

    it('still rejects a Host not in trustedHosts even when the list is non-empty', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, trustedHosts: ['litellm'] }, vi.fn())
      const res = await request(app).get('/').set('Host', 'evil.example')
      expect(res.status).toBe(403)
    })

    it('allows an Origin explicitly named in trustedHosts', async () => {
      const { app } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, trustedHosts: ['litellm'] }, vi.fn())
      const res = await request(app).get('/').set('Host', 'litellm:4000').set('Origin', 'http://litellm:4000')
      expect(res.status).toBe(200)
    })
  })

  describe('WS /api/session/stream origin check', () => {
    let httpServer

    afterEach(() => {
      httpServer?.close()
    })

    function connect(port, origin) {
      return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/session/stream`, { headers: { origin } })
        ws.on('open', () => { resolve(true); ws.close() })
        ws.on('unexpected-response', () => resolve(false))
        ws.on('error', () => resolve(false))
      })
    }

    it('accepts a same-origin upgrade and rejects a cross-origin one', async () => {
      ;({ httpServer } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn()))
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const { port } = httpServer.address()

      await expect(connect(port, `http://127.0.0.1:${port}`)).resolves.toBe(true)
      await expect(connect(port, 'http://evil.example')).resolves.toBe(false)
    })

    it('accepts an upgrade whose Origin is explicitly named in trustedHosts', async () => {
      ;({ httpServer } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, trustedHosts: ['litellm'] }, vi.fn()))
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const { port } = httpServer.address()

      await expect(connect(port, 'http://litellm:4000')).resolves.toBe(true)
    })
  })

  describe('WS /api/session/stream wiring', () => {
    let httpServer

    afterEach(() => {
      httpServer?.close()
    })

    function connectAndCollect(port) {
      return new Promise((resolve) => {
        const messages = []
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/session/stream`)
        ws.on('message', (raw) => {
          messages.push(JSON.parse(raw))
          resolve({ ws, messages })
        })
      })
    }

    it('sends a snapshot of current sessions as soon as the dashboard connects', async () => {
      ;({ httpServer } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000 }, vi.fn()))
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const { port } = httpServer.address()

      const { ws, messages } = await connectAndCollect(port)
      expect(messages[0]).toEqual({ type: 'snapshot', sessions: [] })
      ws.close()
    })

    it('spawns the login PTY via the injected spawnFn when the dashboard sends login:start', async () => {
      const pty = { write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() }
      const spawnFn = vi.fn(() => pty)
      ;({ httpServer } = createServer({ port: 0, host: '127.0.0.1', execTimeoutMs: 1000, readinessTimeoutMs: 10, readinessSettleMs: 1 }, spawnFn))
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const { port } = httpServer.address()

      const { ws } = await connectAndCollect(port)
      ws.send(JSON.stringify({ type: 'login:start' }))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(spawnFn).toHaveBeenCalledTimes(1)
      ws.close()
    })
  })
})

import { describe, it, expect, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createMessagesRouter, messagesToChat } from '../src/routes/messages.js'
import { createTurnSessions } from '../src/turnSessions.js'
import { createTurnEvents } from '../src/turnEvents.js'

function fakeRunner() {
  const pending = []
  return {
    pending,
    runTurn(opts) {
      let resolve
      const promise = new Promise((res) => { resolve = res })
      pending.push({ opts, resolve, kill: vi.fn() })
      return { promise, kill: pending.at(-1).kill }
    },
  }
}

function outcome(overrides = {}) {
  return {
    text: 'Paris',
    usage: { input_tokens: 2, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 4 },
    claudeSessionId: 'claude-uuid-1',
    isError: false,
    stopReason: 'end_turn',
    subtype: 'success',
    model: 'claude-opus-5-5',
    ...overrides,
  }
}

function appWith(runner) {
  const events = createTurnEvents()
  const sessions = createTurnSessions(() => ({ isDirectory: () => true }), events)
  const app = express()
  app.use(express.json())
  app.use(createMessagesRouter({ sessions, runner, timeoutMs: 1000, events }))
  return { app, sessions }
}

const waitForPending = (runner, count = 1) => vi.waitUntil(() => runner.pending.length >= count, { timeout: 2000 })

function parseEvents(text) {
  return text.split('\n\n').filter(Boolean).map((block) => {
    const [eventLine, dataLine] = block.split('\n')
    return { event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) }
  })
}

const weatherTool = { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }

describe('messagesToChat', () => {
  it('maps system (string or blocks) and plain messages', () => {
    expect(messagesToChat({ model: 'sonnet', max_tokens: 10, system: [{ type: 'text', text: 'Be terse.' }], messages: [{ role: 'user', content: 'hi' }] }).chat).toEqual({
      model: 'sonnet',
      messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }],
      max_tokens: 10,
    })
  })

  it('maps tool_use and tool_result blocks to an assistant tool call and tool messages, keeping trailing user text', () => {
    const { chat } = messagesToChat({ messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '...', signature: 's' }, { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Lahore' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '31C' }] }, { type: 'text', text: 'and tomorrow?' }] },
    ] })
    expect(chat.messages).toEqual([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lahore"}' } }] },
      { role: 'tool', tool_call_id: 'toolu_1', content: '31C' },
      { role: 'user', content: [{ type: 'text', text: 'and tomorrow?' }] },
    ])
  })

  it('maps image blocks to image_url parts (base64 as a data URI, url as is)', () => {
    const { chat } = messagesToChat({ messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } },
    ] }] })
    expect(chat.messages[0].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
    ])
  })

  it('maps tools, tool_choice, stop_sequences, structured output and effort', () => {
    const schema = { type: 'object', properties: { capital: { type: 'string' } } }
    const { chat } = messagesToChat({
      messages: [{ role: 'user', content: 'hi' }], tools: [weatherTool], tool_choice: { type: 'any' },
      stop_sequences: ['END'], output_config: { format: { type: 'json_schema', schema }, effort: 'high' },
    })
    expect(chat.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: weatherTool.input_schema } }])
    expect(chat.tool_choice).toBe('required')
    expect(chat.stop).toEqual(['END'])
    expect(chat.response_format.json_schema.schema).toEqual(schema)
    expect(chat.reasoning_effort).toBe('high')
    expect(messagesToChat({ messages: [{ role: 'user', content: 'hi' }], tools: [weatherTool], tool_choice: { type: 'tool', name: 'get_weather' } }).chat.tool_choice)
      .toEqual({ type: 'function', function: { name: 'get_weather' } })
  })

  it.each([
    [{ messages: [] }, 'messages'],
    [{ messages: [{ role: 'system', content: 'x' }] }, 'messages[0]'],
    [{ messages: [{ role: 'user', content: [{ type: 'document', source: {} }] }] }, 'messages[0]'],
    [{ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'web_search_20250305', name: 'web_search' }] }, 'tools'],
  ])('refuses %j, naming %s', (body, param) => {
    const { failure } = messagesToChat(body)
    expect(failure.status).toBe(400)
    expect(failure.param).toBe(param)
  })
})

describe('POST /v1/messages', () => {
  it('answers with an Anthropic message: text block, end_turn, and the CLI usage passed through', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/messages').set('x-api-key', 'unused').set('anthropic-version', '2023-06-01')
      .send({ model: 'sonnet', max_tokens: 100, system: 'One word.', messages: [{ role: 'user', content: 'Capital of France?' }] }).then((r) => r)
    await waitForPending(runner)
    expect(runner.pending[0].opts.systemPrompt).toBe('One word.')
    runner.pending[0].resolve(outcome())
    const res = await pending
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      id: expect.stringMatching(/^msg_/), type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'Paris' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 10, output_tokens: 4 },
    })
  })

  it('returns client tool calls as tool_use blocks with parsed input', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/messages').send({ model: 'sonnet', max_tokens: 100, tools: [weatherTool], messages: [{ role: 'user', content: 'Weather?' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ text: 'Checking.', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' }] }))
    const res = await pending
    expect(res.body.stop_reason).toBe('tool_use')
    expect(res.body.content).toEqual([{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Lahore' } }])
  })

  it('reports end_turn, not tool_use, for a structured-output turn that produced no client tool call', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/messages').send({ model: 'sonnet', max_tokens: 100, messages: [{ role: 'user', content: 'x' }], output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ text: '{"a":1}', stopReason: 'tool_use' }))
    expect((await pending).body.stop_reason).toBe('end_turn')
  })

  it('uses Anthropic\'s error shape and status for a rejected request and for a failed turn', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const bad = await request(app).post('/v1/messages').send({ model: 'sonnet', messages: [] })
    expect(bad.status).toBe(400)
    expect(bad.body).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: expect.any(String) } })

    const pending = request(app).post('/v1/messages').send({ model: 'sonnet', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, text: 'limit reached', errorKind: 'rate_limit' }))
    const res = await pending
    expect(res.status).toBe(429)
    expect(res.body).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'limit reached' } })
  })

  it('streams text then a tool call as sequential content blocks, closing each before the next', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/messages').send({ model: 'sonnet', max_tokens: 100, stream: true, tools: [weatherTool], messages: [{ role: 'user', content: 'Weather?' }] }).then((r) => r)
    await waitForPending(runner)
    const { opts } = runner.pending[0]
    opts.onDelta('Check')
    opts.onDelta('ing.')
    opts.onToolCallDelta({ index: 0, id: 'toolu_1', name: 'get_weather', argumentsFragment: '' })
    opts.onToolCallDelta({ index: 0, argumentsFragment: '{"city":"Lahore"}' })
    runner.pending[0].resolve(outcome({ text: 'Checking.', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' }] }))
    const events = parseEvents((await pending).text)
    expect(events.map((e) => e.event)).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ])
    expect(events.every((e) => e.data.type === e.event)).toBe(true)
    expect(events[1].data).toEqual({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    expect(events[5].data).toEqual({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } })
    expect(events[6].data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"city":"Lahore"}' })
    expect(events[8].data).toEqual({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 10, output_tokens: 4 } })
  })

  it('reports a turn that fails mid-stream as an Anthropic error event', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/messages').send({ model: 'sonnet', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, text: 'not signed in', errorKind: 'authentication_failed' }))
    const events = parseEvents((await pending).text)
    expect(events.at(-1).event).toBe('error')
    expect(events.at(-1).data.error.type).toBe('authentication_error')
  })
})

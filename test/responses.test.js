import { describe, it, expect, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createResponsesRouter, responsesToChat } from '../src/routes/responses.js'
import { createTurnSessions } from '../src/turnSessions.js'
import { createTurnEvents } from '../src/turnEvents.js'

function fakeRunner() {
  const pending = []
  return {
    pending,
    runTurn(opts) {
      let resolve, reject
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      pending.push({ opts, resolve, reject, kill: vi.fn() })
      return { promise, kill: pending.at(-1).kill }
    },
  }
}

function outcome(overrides = {}) {
  return {
    text: 'Paris',
    usage: { input_tokens: 2, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 4 },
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
  app.use(createResponsesRouter({ sessions, runner, timeoutMs: 1000, events }))
  return { app, sessions }
}

const waitForPending = (runner, count = 1) => vi.waitUntil(() => runner.pending.length >= count, { timeout: 2000 })

function parseEvents(text) {
  return text.split('\n\n').filter(Boolean).map((block) => {
    const [eventLine, dataLine] = block.split('\n')
    return { event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) }
  })
}

const weatherTool = { type: 'function', name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }

describe('responsesToChat', () => {
  it('turns a string input and instructions into a system and a user message', () => {
    expect(responsesToChat({ model: 'sonnet', instructions: 'Be terse.', input: 'hi' }).chat).toEqual({
      model: 'sonnet',
      messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }],
    })
  })

  it('maps message items with input_text/output_text parts to chat text parts', () => {
    const { chat } = responsesToChat({ input: [
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi there' }] },
      { role: 'developer', content: 'stay brief' },
    ] })
    expect(chat.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
      { role: 'developer', content: 'stay brief' },
    ])
  })

  it('maps function_call / function_call_output items to an assistant tool call and a tool message, merging parallel calls', () => {
    const { chat } = responsesToChat({ input: [
      { role: 'user', content: 'weather?' },
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"Lahore"}' },
      { type: 'function_call', call_id: 'c2', name: 'get_weather', arguments: '{"city":"Karachi"}' },
      { type: 'function_call_output', call_id: 'c1', output: '31C' },
      { type: 'function_call_output', call_id: 'c2', output: { temp: 28 } },
    ] })
    expect(chat.messages).toEqual([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lahore"}' } },
        { id: 'c2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Karachi"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: '31C' },
      { role: 'tool', tool_call_id: 'c2', content: '{"temp":28}' },
    ])
  })

  it('nests flat Responses function tools under `function`, and maps tool_choice, text.format and reasoning.effort', () => {
    const schema = { type: 'object', properties: { capital: { type: 'string' } } }
    const { chat } = responsesToChat({
      input: 'hi', tools: [weatherTool], tool_choice: { type: 'function', name: 'get_weather' },
      text: { format: { type: 'json_schema', name: 'a', schema } }, reasoning: { effort: 'minimal' },
    })
    expect(chat.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: weatherTool.parameters } }])
    expect(chat.tool_choice).toEqual({ type: 'function', function: { name: 'get_weather' } })
    expect(chat.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'a', schema } })
    expect(chat.reasoning_effort).toBe('minimal')
    expect(responsesToChat({ input: 'hi', max_output_tokens: 64 }).chat.max_completion_tokens).toBe(64)
  })

  it.each([
    [{ input: 'hi', previous_response_id: 'resp_1' }, 'previous_response_id'],
    [{ input: 'hi', conversation: 'conv_1' }, 'conversation'],
    [{ input: 'hi', tools: [{ type: 'web_search' }] }, 'tools'],
    [{ input: [{ type: 'item_reference', id: 'x' }] }, 'input[0]'],
    [{ input: [] }, 'input'],
    [{}, 'input'],
  ])('refuses %j, naming %s', (body, param) => {
    const { failure } = responsesToChat(body)
    expect(failure.status).toBe(400)
    expect(failure.param).toBe(param)
  })
})

describe('POST /v1/responses', () => {
  it('answers a simple request with a completed response holding one assistant message and usage', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'sonnet', instructions: 'One word.', input: 'Capital of France?' }).then((r) => r)
    await waitForPending(runner)
    expect(runner.pending[0].opts.systemPrompt).toBe('One word.')
    expect(runner.pending[0].opts.content).toContain('Capital of France?')
    runner.pending[0].resolve(outcome())
    const res = await pending
    expect(res.status).toBe(200)
    expect(res.body).toEqual(expect.objectContaining({ object: 'response', status: 'completed', model: 'claude-opus-5-5', error: null }))
    expect(res.body.id).toMatch(/^resp_/)
    expect(res.body.output).toEqual([
      { id: expect.stringMatching(/^msg_/), type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Paris', annotations: [], logprobs: [] }] },
    ])
    expect(res.body.usage).toEqual({ input_tokens: 12, input_tokens_details: { cached_tokens: 10 }, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 16 })
  })

  it('needs no session header, and bridges function tools to the runner in chat shape', async () => {
    const runner = fakeRunner()
    const { app, sessions } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'sonnet', input: 'Weather in Lahore?', tools: [weatherTool] }).then((r) => r)
    await waitForPending(runner)
    expect(runner.pending[0].opts.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: weatherTool.parameters } }])
    runner.pending[0].resolve(outcome({ text: '', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' }] }))
    const res = await pending
    expect(res.body.output).toEqual([
      { id: 'fc_toolu_1', type: 'function_call', status: 'completed', call_id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' },
    ])
    expect(sessions.list()[0].sessionId).toMatch(/^anon-/)
  })

  it('rejects an untranslatable request with an OpenAI-shaped 400 before any turn starts', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/responses').send({ model: 'sonnet', input: 'hi', previous_response_id: 'resp_1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', param: 'previous_response_id' }))
    expect(runner.pending).toHaveLength(0)
  })

  it('maps a failed turn to the same HTTP status and error shape as chat completions', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'gpt-4o', input: 'hi' }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, text: 'no such model', errorKind: 'model_not_found' }))
    const res = await pending
    expect(res.status).toBe(404)
    expect(res.body.error).toEqual(expect.objectContaining({ code: 'model_not_found', param: 'model' }))
  })

  it('streams text as the documented event sequence, ending in response.completed with the full output', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'sonnet', input: 'hi', stream: true }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].opts.onDelta('Par')
    runner.pending[0].opts.onDelta('is')
    runner.pending[0].resolve(outcome())
    const res = await pending
    expect(res.headers['content-type']).toMatch(/text\/event-stream/)
    const events = parseEvents(res.text)
    expect(events.map((e) => e.event)).toEqual([
      'response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
      'response.output_text.delta', 'response.output_text.delta', 'response.output_text.done',
      'response.content_part.done', 'response.output_item.done', 'response.completed',
    ])
    expect(events.every((e, i) => e.data.type === e.event && e.data.sequence_number === i)).toBe(true)
    expect(events.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta)).toEqual(['Par', 'is'])
    const final = events.at(-1).data.response
    expect(final.status).toBe('completed')
    expect(final.output[0].content[0].text).toBe('Paris')
    expect(final.usage.total_tokens).toBe(16)
  })

  it('streams a function call as an output item with argument deltas', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'sonnet', input: 'Weather?', tools: [weatherTool], stream: true }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].opts.onToolCallDelta({ index: 0, id: 'toolu_1', name: 'get_weather', argumentsFragment: '' })
    runner.pending[0].opts.onToolCallDelta({ index: 0, argumentsFragment: '{"city":' })
    runner.pending[0].opts.onToolCallDelta({ index: 0, argumentsFragment: '"Lahore"}' })
    runner.pending[0].resolve(outcome({ text: '', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' }] }))
    const events = parseEvents((await pending).text)
    expect(events.map((e) => e.event)).toEqual([
      'response.created', 'response.in_progress', 'response.output_item.added',
      'response.function_call_arguments.delta', 'response.function_call_arguments.delta',
      'response.function_call_arguments.done', 'response.output_item.done', 'response.completed',
    ])
    expect(events[2].data.item).toEqual({ id: 'fc_toolu_1', type: 'function_call', status: 'in_progress', call_id: 'toolu_1', name: 'get_weather', arguments: '' })
    expect(events.at(-1).data.response.output).toEqual([
      { id: 'fc_toolu_1', type: 'function_call', status: 'completed', call_id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Lahore"}' },
    ])
  })

  it('streams a structured-output result as text taken from the final result', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({
      model: 'sonnet', input: 'Capital?', stream: true, text: { format: { type: 'json_schema', name: 'a', schema: { type: 'object' } } },
    }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ text: '{"capital":"Paris"}', stopReason: 'tool_use' }))
    const events = parseEvents((await pending).text)
    expect(events.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta)).toEqual(['{"capital":"Paris"}'])
    expect(events.at(-1).event).toBe('response.completed')
  })

  it('reports a turn that fails mid-stream as an error event followed by response.failed', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const pending = request(app).post('/v1/responses').send({ model: 'sonnet', input: 'hi', stream: true }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, text: 'limit reached', errorKind: 'rate_limit' }))
    const events = parseEvents((await pending).text)
    expect(events.slice(-2).map((e) => e.event)).toEqual(['error', 'response.failed'])
    expect(events.at(-2).data).toEqual(expect.objectContaining({ code: 'rate_limit_exceeded', message: 'limit reached' }))
    expect(events.at(-1).data.response.status).toBe('failed')
  })
})

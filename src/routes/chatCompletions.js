import { Router } from 'express'
import { createChatTurns, mapUsage, mapFinishReason } from '../chatTurn.js'

function mapToolCalls(toolCalls) {
  return toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }))
}

function sseWrite(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

// OpenAI's error object: every field present, null when it does not apply.
export function openAiError(failure) {
  return { error: { message: failure.message, type: failure.type, param: failure.param ?? null, code: failure.code ?? null } }
}

// Errors that are the client's own input, or a turn that may already have
// done work, won't end differently on a retry; OpenAI SDKs (and anything
// following their x-should-retry header convention) take this as a signal
// not to auto-retry. Rate limits and overload are left retryable, with
// Retry-After when the CLI said when the limit resets.
export function sendOpenAiFailure(res, failure) {
  if (failure.noRetry) res.set('x-should-retry', 'false')
  if (failure.retryAfter !== undefined) res.set('Retry-After', String(failure.retryAfter))
  return res.status(failure.status).json(openAiError(failure))
}

// `turns` is the server-wide shared instance (one session lock across every
// endpoint); a router built without one, as the tests do, gets its own.
export function createChatCompletionsRouter({ sessions, runner, timeoutMs, events, turns = createChatTurns({ sessions, runner, timeoutMs, events }) }) {
  const router = Router()

  router.post('/v1/chat/completions', async (req, res) => {
    // Headers let a client keep the JSON body pure OpenAI wire format (no
    // app-specific fields); body fields remain supported for existing
    // callers, with the header taking precedence when both are given.
    const { turn, failure } = turns.begin({
      sessionId: req.get('x-session-id') || req.body?.sessionId,
      projectPath: req.get('x-project-path') || req.body?.projectPath,
      body: req.body,
    })
    if (failure) return sendOpenAiFailure(res, failure)

    const { model, wholeText } = turn
    const id = `chatcmpl-local-${turn.sessionId}-${Date.now()}`
    const created = Math.floor(Date.now() / 1000)
    const chunk = (chunkModel, choices, extra = {}) => ({ id, object: 'chat.completion.chunk', created, model: chunkModel ?? 'claude-code-local', choices, ...extra })
    const deltaChoice = (delta, finishReason = null) => [{ index: 0, delta, finish_reason: finishReason, logprobs: null }]

    if (req.body.stream === true) {
      const pending = turn.run({
        res,
        onDelta: (text) => sseWrite(res, chunk(model, deltaChoice({ content: text }))),
        onToolCallDelta: ({ index, id: toolCallId, name, argumentsFragment }) => {
          const delta = toolCallId !== undefined
            ? { index, id: toolCallId, type: 'function', function: { name, arguments: argumentsFragment } }
            : { index, function: { arguments: argumentsFragment } }
          sseWrite(res, chunk(model, deltaChoice({ tool_calls: [delta] })))
        },
      })

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      sseWrite(res, chunk(model, deltaChoice({ role: 'assistant', content: '' })))

      const outcome = await pending
      if (outcome.failure) {
        // Headers are already committed to text/event-stream at this point,
        // so an error can't become a JSON error response — the closest
        // equivalent is an error-shaped chunk before the stream ends, which
        // is what the OpenAI SDKs look for to raise APIError from a stream.
        sseWrite(res, { id, ...openAiError(outcome.failure) })
      } else {
        const { result } = outcome
        if (wholeText && result.text) sseWrite(res, chunk(model, deltaChoice({ content: result.text })))
        sseWrite(res, chunk(result.model ?? model, deltaChoice({}, mapFinishReason(result))))
        if (req.body.stream_options?.include_usage) {
          sseWrite(res, chunk(result.model ?? model, [], { usage: mapUsage(result.usage) }))
        }
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    const outcome = await turn.run({ res })
    if (outcome.failure) return sendOpenAiFailure(res, outcome.failure)

    const { result } = outcome
    const message = result.toolCalls?.length
      ? { role: 'assistant', content: result.text || null, tool_calls: mapToolCalls(result.toolCalls), refusal: null }
      : { role: 'assistant', content: result.text, refusal: null }
    return res.json({
      id,
      object: 'chat.completion',
      created,
      model: result.model ?? model ?? 'claude-code-local',
      choices: [{ index: 0, message, finish_reason: mapFinishReason(result), logprobs: null }],
      usage: mapUsage(result.usage),
    })
  })

  return router
}

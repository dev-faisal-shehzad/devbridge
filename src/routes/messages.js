import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { createChatTurns } from '../chatTurn.js'

// Anthropic's Messages API (`POST /v1/messages`), for clients built on the
// Anthropic SDK. Like the Responses route it is a wire-format translation
// over the shared turn path: the request becomes a chat-completions-shaped
// body, and the outcome is rendered as Anthropic content blocks and stream
// events. Extended thinking is not surfaced: the reply carries text and
// tool_use blocks only.

function invalid(message, param = null) {
  return { failure: { status: 400, message, type: 'invalid_request_error', code: null, param, noRetry: true } }
}

const ANTHROPIC_ERROR_TYPE_BY_STATUS = {
  400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error',
  409: 'invalid_request_error', 413: 'request_too_large', 429: 'rate_limit_error', 503: 'overloaded_error', 504: 'timeout_error',
}

export function anthropicError(failure) {
  return { type: 'error', error: { type: ANTHROPIC_ERROR_TYPE_BY_STATUS[failure.status] ?? 'api_error', message: failure.message } }
}

function sendFailure(res, failure) {
  if (failure.noRetry) res.set('x-should-retry', 'false')
  if (failure.retryAfter !== undefined) res.set('Retry-After', String(failure.retryAfter))
  return res.status(failure.status).json(anthropicError(failure))
}

function textOfBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
}

function imageUrlOf(source) {
  if (source?.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string') {
    return `data:${source.media_type};base64,${source.data}`
  }
  if (source?.type === 'url' && typeof source.url === 'string') return source.url
  return null
}

// One Anthropic message can hold what chat completions spreads over
// several: an assistant turn's text and tool_use blocks become one assistant
// message with tool_calls; a user turn's tool_result blocks become `tool`
// messages, followed by a user message for whatever text/images remain.
function messageToChat(message, param) {
  const { role, content } = message ?? {}
  if (role !== 'user' && role !== 'assistant') return invalid(`${param}.role must be "user" or "assistant"`, param)
  if (typeof content === 'string') return { messages: [{ role, content }] }
  if (!Array.isArray(content)) return invalid(`${param}.content must be a string or an array of content blocks`, param)

  const parts = []
  const toolCalls = []
  const toolResults = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image') {
      const url = imageUrlOf(block.source)
      if (!url) return invalid(`${param}: image source must be {type: "base64", media_type, data} or {type: "url", url}`, param)
      parts.push({ type: 'image_url', image_url: { url } })
    } else if (block?.type === 'tool_use' && role === 'assistant') {
      if (typeof block.id !== 'string' || typeof block.name !== 'string') return invalid(`${param}: tool_use blocks need a string id and name`, param)
      toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } })
    } else if (block?.type === 'tool_result' && role === 'user') {
      if (typeof block.tool_use_id !== 'string') return invalid(`${param}: tool_result blocks need a string tool_use_id`, param)
      const text = textOfBlocks(block.content)
      toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.is_error ? `Error: ${text}` : text })
    } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
      // The model's own earlier reasoning, replayed by the client; the
      // visible turns already carry the context.
    } else {
      return invalid(`${param}: unsupported content block type ${JSON.stringify(block?.type)} on a ${role} message`, param)
    }
  }

  if (role === 'assistant') {
    const text = parts.map((p) => p.text ?? '').join('')
    if (toolCalls.length > 0) return { messages: [{ role, content: text || null, tool_calls: toolCalls }] }
    return { messages: [{ role, content: parts }] }
  }
  const messages = [...toolResults]
  if (parts.length > 0) messages.push({ role, content: parts })
  return { messages }
}

export function messagesToChat(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalid('request body must be a JSON object')
  if (!Array.isArray(body.messages) || body.messages.length === 0) return invalid('messages must be a non-empty array', 'messages')

  const messages = []
  const system = textOfBlocks(body.system)
  if (system) messages.push({ role: 'system', content: system })
  for (const [i, message] of body.messages.entries()) {
    const converted = messageToChat(message, `messages[${i}]`)
    if (converted.failure) return converted
    messages.push(...converted.messages)
  }

  const chat = { model: body.model, messages }

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) return invalid('tools must be an array', 'tools')
    // Client-defined tools have no `type` (or "custom"); anything else is
    // one of Anthropic's server-run tools, which this server cannot run.
    const serverTool = body.tools.find((t) => t?.type !== undefined && t.type !== 'custom')
    if (serverTool) return invalid(`unsupported tool type ${JSON.stringify(serverTool.type)}: only client-defined tools are available`, 'tools')
    if (body.tools.length > 0) {
      chat.tools = body.tools.map((t) => ({ type: 'function', function: { name: t?.name, description: t?.description, parameters: t?.input_schema ?? { type: 'object', properties: {} } } }))
    }
  }

  const choice = body.tool_choice
  if (choice?.type === 'auto' || choice?.type === 'none') chat.tool_choice = choice.type
  else if (choice?.type === 'any') chat.tool_choice = 'required'
  else if (choice?.type === 'tool' && typeof choice.name === 'string') chat.tool_choice = { type: 'function', function: { name: choice.name } }
  else if (choice !== undefined && choice !== null) return invalid('tool_choice must be {type: "auto" | "any" | "none"} or {type: "tool", name}', 'tool_choice')

  if (body.stop_sequences !== undefined && body.stop_sequences !== null) {
    if (!Array.isArray(body.stop_sequences)) return invalid('stop_sequences must be an array of strings', 'stop_sequences')
    if (body.stop_sequences.length > 0) chat.stop = body.stop_sequences
  }

  const format = body.output_config?.format
  if (format?.type === 'json_schema') chat.response_format = { type: 'json_schema', json_schema: { name: 'output', schema: format.schema } }
  else if (format !== undefined && format !== null) return invalid('output_config.format.type must be "json_schema"', 'output_config.format')

  if (body.output_config?.effort !== undefined && body.output_config.effort !== null) chat.reasoning_effort = body.output_config.effort
  if (body.max_tokens !== undefined && body.max_tokens !== null) chat.max_tokens = body.max_tokens

  return { chat }
}

// tool_use only when the turn really produced client tool calls (see
// mapFinishReason in chatTurn.js for the StructuredOutput case).
function stopReasonOf(result) {
  if (result.stopReason === 'tool_use') return result.toolCalls?.length ? 'tool_use' : 'end_turn'
  if (result.stopReason === 'max_tokens' || result.stopReason === 'stop_sequence') return result.stopReason
  return 'end_turn'
}

// The CLI's usage block is already Anthropic's own shape.
function usageOf(usage) {
  return {
    input_tokens: usage?.input_tokens ?? 0,
    cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
  }
}

function parseToolInput(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson || '{}')
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function createMessagesRouter({ sessions, runner, timeoutMs, events, turns = createChatTurns({ sessions, runner, timeoutMs, events }) }) {
  const router = Router()

  router.post('/v1/messages', async (req, res) => {
    const body = req.body
    const translated = messagesToChat(body)
    if (translated.failure) return sendFailure(res, translated.failure)

    const { turn, failure } = turns.begin({
      sessionId: req.get('x-session-id') || undefined,
      projectPath: req.get('x-project-path') || undefined,
      body: translated.chat,
    })
    if (failure) return sendFailure(res, failure)

    const id = `msg_${randomUUID().replaceAll('-', '')}`
    const envelope = (model) => ({ id, type: 'message', role: 'assistant', model: model ?? turn.model ?? 'claude-code-local' })

    if (body.stream !== true) {
      const outcome = await turn.run({ res })
      if (outcome.failure) return sendFailure(res, outcome.failure)
      const { result } = outcome
      const content = []
      if (result.text) content.push({ type: 'text', text: result.text })
      for (const call of result.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: parseToolInput(call.arguments) })
      return res.json({ ...envelope(result.model), content, stop_reason: stopReasonOf(result), stop_sequence: null, usage: usageOf(result.usage) })
    }

    // Streaming: content blocks are strictly sequential in this format, so
    // the open block is closed before the next one starts.
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    let nextIndex = 0
    let openIndex = null
    let textIndex = null
    const toolBlockIndexes = new Map()
    const closeOpenBlock = () => {
      if (openIndex === null) return
      send('content_block_stop', { index: openIndex })
      openIndex = null
    }
    const appendText = (text) => {
      if (textIndex === null || openIndex !== textIndex) {
        closeOpenBlock()
        textIndex = nextIndex++
        openIndex = textIndex
        send('content_block_start', { index: textIndex, content_block: { type: 'text', text: '' } })
      }
      send('content_block_delta', { index: textIndex, delta: { type: 'text_delta', text } })
    }

    const pending = turn.run({
      res,
      onDelta: appendText,
      onToolCallDelta: ({ index, id: callId, name, argumentsFragment }) => {
        if (!toolBlockIndexes.has(index)) {
          closeOpenBlock()
          const blockIndex = nextIndex++
          toolBlockIndexes.set(index, blockIndex)
          openIndex = blockIndex
          send('content_block_start', { index: blockIndex, content_block: { type: 'tool_use', id: callId, name, input: {} } })
        }
        if (argumentsFragment) {
          send('content_block_delta', { index: toolBlockIndexes.get(index), delta: { type: 'input_json_delta', partial_json: argumentsFragment } })
        }
      },
    })

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    send('message_start', { message: { ...envelope(), content: [], stop_reason: null, stop_sequence: null, usage: usageOf(null) } })

    const outcome = await pending
    if (outcome.failure) {
      send('error', { error: anthropicError(outcome.failure).error })
      return res.end()
    }
    const { result } = outcome
    if (turn.wholeText && result.text) appendText(result.text)
    closeOpenBlock()
    send('message_delta', { delta: { stop_reason: stopReasonOf(result), stop_sequence: null }, usage: usageOf(result.usage) })
    send('message_stop', {})
    res.end()
  })

  return router
}

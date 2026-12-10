import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { createChatTurns, mapUsage } from '../chatTurn.js'
import { openAiError, sendOpenAiFailure } from './chatCompletions.js'

// OpenAI's Responses API (`POST /v1/responses`), which newer OpenAI SDKs and
// agent frameworks call by default instead of chat completions. It is a
// second wire format over the same turn: the request is translated into the
// chat-completions shape, run through the shared turn path (so validation,
// tool bridging, the session lock and error mapping are identical), and the
// outcome is rendered back as Responses output items and stream events.
//
// Stateless only: there is no server-side response store, so a request
// that relies on one (previous_response_id, conversation, item_reference)
// is refused rather than answered without its history.

function invalid(message, param = null) {
  return { failure: { status: 400, message, type: 'invalid_request_error', code: null, param, noRetry: true } }
}

// A message item's content: a plain string, or parts. Text parts of either
// direction (input_text from the user, output_text replayed from an earlier
// assistant turn) become chat text parts; an image becomes an image_url part.
function contentToChat(content, param) {
  if (typeof content === 'string') return { content }
  if (!Array.isArray(content)) return invalid(`${param} must be a string or an array of content parts`, param)
  const parts = []
  for (const part of content) {
    if ((part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part?.type === 'input_image' && typeof part.image_url === 'string') {
      parts.push({ type: 'image_url', image_url: { url: part.image_url } })
    } else if (part?.type === 'refusal' && typeof part.refusal === 'string') {
      parts.push({ type: 'text', text: part.refusal })
    } else {
      return invalid(`unsupported content part type ${JSON.stringify(part?.type)} in ${param}`, param)
    }
  }
  return { content: parts }
}

export function responsesToChat(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalid('request body must be a JSON object')
  for (const field of ['previous_response_id', 'conversation']) {
    if (body[field] !== undefined && body[field] !== null) {
      return invalid(`${field} is not supported: this server keeps no response history, so send the full conversation in input`, field)
    }
  }
  if (body.background === true) return invalid('background responses are not supported', 'background')

  const messages = []
  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    messages.push({ role: 'system', content: body.instructions })
  }

  const items = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input
  if (!Array.isArray(items) || items.length === 0) return invalid('input must be a non-empty string or array of input items', 'input')

  for (const [i, item] of items.entries()) {
    const param = `input[${i}]`
    if (item === null || typeof item !== 'object') return invalid(`${param} must be an object`, param)
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || typeof item.name !== 'string' || typeof item.arguments !== 'string') {
        return invalid(`${param} must be {type: "function_call", call_id, name, arguments}`, param)
      }
      const call = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }
      // Parallel calls arrive as consecutive items; chat completions
      // carries them on a single assistant message.
      const previous = messages.at(-1)
      if (previous?.role === 'assistant' && previous.tool_calls && previous.content === null) previous.tool_calls.push(call)
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] })
    } else if (item.type === 'function_call_output') {
      if (typeof item.call_id !== 'string') return invalid(`${param} must have a string call_id`, param)
      const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: output })
    } else if (item.type === 'reasoning') {
      // The model's own earlier reasoning, replayed by the client. There
      // is nothing to feed it back into; the visible turns carry the context.
    } else if (item.type === undefined || item.type === 'message') {
      if (!['user', 'assistant', 'system', 'developer'].includes(item.role)) return invalid(`${param}.role must be user, assistant, system or developer`, param)
      const converted = contentToChat(item.content, `${param}.content`)
      if (converted.failure) return converted
      messages.push({ role: item.role, content: converted.content })
    } else {
      return invalid(`unsupported input item type ${JSON.stringify(item.type)}`, param)
    }
  }

  const chat = { model: body.model, messages }

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) return invalid('tools must be an array', 'tools')
    const unsupported = body.tools.find((t) => t?.type !== 'function')
    if (unsupported) {
      return invalid(`unsupported tool type ${JSON.stringify(unsupported?.type)}: only function tools are available (no built-in web search, file search, code interpreter or computer use)`, 'tools')
    }
    // Responses puts name/description/parameters at the top level of a
    // tool; chat completions nests them under `function`.
    if (body.tools.length > 0) {
      chat.tools = body.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters ?? { type: 'object', properties: {} } } }))
    }
  }

  const choice = body.tool_choice
  if (choice === 'auto' || choice === 'none' || choice === 'required') chat.tool_choice = choice
  else if (choice?.type === 'function' && typeof choice.name === 'string') chat.tool_choice = { type: 'function', function: { name: choice.name } }
  else if (choice !== undefined && choice !== null) return invalid('tool_choice must be "auto", "none", "required", or {type: "function", name}', 'tool_choice')

  const format = body.text?.format
  if (format?.type === 'json_schema') chat.response_format = { type: 'json_schema', json_schema: { name: format.name, schema: format.schema } }
  else if (format?.type === 'json_object') chat.response_format = { type: 'json_object' }
  else if (format !== undefined && format !== null && format.type !== 'text') return invalid('text.format.type must be one of text, json_object, json_schema', 'text.format')

  if (body.reasoning?.effort !== undefined && body.reasoning.effort !== null) chat.reasoning_effort = body.reasoning.effort
  if (body.max_output_tokens !== undefined && body.max_output_tokens !== null) chat.max_completion_tokens = body.max_output_tokens

  return { chat }
}

function mapResponseUsage(usage) {
  const chatUsage = mapUsage(usage)
  return {
    input_tokens: chatUsage.prompt_tokens,
    input_tokens_details: { cached_tokens: chatUsage.prompt_tokens_details.cached_tokens },
    output_tokens: chatUsage.completion_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: chatUsage.total_tokens,
  }
}

function messageItem(id, text, status) {
  return { id, type: 'message', role: 'assistant', status, content: status === 'completed' ? [{ type: 'output_text', text, annotations: [], logprobs: [] }] : [] }
}

function functionCallItem(call, status) {
  return { id: `fc_${call.id}`, type: 'function_call', status, call_id: call.id, name: call.name, arguments: call.arguments }
}

// The response object, echoing back the request settings a client reads
// off it. `status`/`output`/`usage` are filled in as the turn progresses.
function responseEnvelope(id, createdAt, body, model) {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status: 'in_progress',
    background: false,
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    model: model ?? 'claude-code-local',
    output: [],
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    previous_response_id: null,
    reasoning: { effort: body.reasoning?.effort ?? null, summary: null },
    store: false,
    temperature: body.temperature ?? 1,
    text: body.text ?? { format: { type: 'text' } },
    tool_choice: body.tool_choice ?? 'auto',
    tools: body.tools ?? [],
    top_p: body.top_p ?? 1,
    truncation: 'disabled',
    usage: null,
    user: body.user ?? null,
    metadata: body.metadata ?? {},
  }
}

function completedStatus(result) {
  return result.stopReason === 'max_tokens'
    ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
    : { status: 'completed', incomplete_details: null }
}

export function createResponsesRouter({ sessions, runner, timeoutMs, events, turns = createChatTurns({ sessions, runner, timeoutMs, events }) }) {
  const router = Router()

  router.post('/v1/responses', async (req, res) => {
    const body = req.body
    const translated = responsesToChat(body)
    if (translated.failure) return sendOpenAiFailure(res, translated.failure)

    const { turn, failure } = turns.begin({
      sessionId: req.get('x-session-id') || undefined,
      projectPath: req.get('x-project-path') || undefined,
      body: translated.chat,
    })
    if (failure) return sendOpenAiFailure(res, failure)

    const id = `resp_${randomUUID().replaceAll('-', '')}`
    const messageId = `msg_${randomUUID().replaceAll('-', '')}`
    const createdAt = Math.floor(Date.now() / 1000)

    if (body.stream !== true) {
      const outcome = await turn.run({ res })
      if (outcome.failure) return sendOpenAiFailure(res, outcome.failure)
      const { result } = outcome
      const output = []
      if (result.text) output.push(messageItem(messageId, result.text, 'completed'))
      for (const call of result.toolCalls ?? []) output.push(functionCallItem(call, 'completed'))
      return res.json({ ...responseEnvelope(id, createdAt, body, result.model ?? turn.model), ...completedStatus(result), output, usage: mapResponseUsage(result.usage) })
    }

    // Streaming. Every event carries its own type and a running sequence
    // number; output items open on their first delta and are closed, in
    // order, once the turn ends.
    let sequence = 0
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`)
    const output = []
    let message = null
    const calls = new Map()

    const appendText = (text) => {
      if (!message) {
        message = { outputIndex: output.length, text: '' }
        output.push(null)
        send('response.output_item.added', { output_index: message.outputIndex, item: messageItem(messageId, '', 'in_progress') })
        send('response.content_part.added', { item_id: messageId, output_index: message.outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } })
      }
      message.text += text
      send('response.output_text.delta', { item_id: messageId, output_index: message.outputIndex, content_index: 0, delta: text, logprobs: [] })
    }

    const pending = turn.run({
      res,
      onDelta: appendText,
      onToolCallDelta: ({ index, id: callId, name, argumentsFragment }) => {
        let call = calls.get(index)
        if (!call) {
          call = { id: callId, name, arguments: '', outputIndex: output.length }
          calls.set(index, call)
          output.push(null)
          send('response.output_item.added', { output_index: call.outputIndex, item: functionCallItem(call, 'in_progress') })
        }
        if (argumentsFragment) {
          call.arguments += argumentsFragment
          send('response.function_call_arguments.delta', { item_id: `fc_${call.id}`, output_index: call.outputIndex, delta: argumentsFragment })
        }
      },
    })

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    const envelope = responseEnvelope(id, createdAt, body, turn.model)
    send('response.created', { response: envelope })
    send('response.in_progress', { response: envelope })

    const outcome = await pending
    if (outcome.failure) {
      // Headers are committed, so the failure travels in the stream: the
      // `error` event is what the OpenAI SDKs raise from.
      const { error } = openAiError(outcome.failure)
      send('error', { code: error.code ?? error.type, message: error.message, param: error.param })
      send('response.failed', { response: { ...envelope, status: 'failed', error: { code: error.code ?? error.type, message: error.message } } })
      return res.end()
    }

    const { result } = outcome
    // A structured-output turn streams no text deltas (see chatTurn.js);
    // its JSON arrives whole, here.
    if (turn.wholeText && result.text) appendText(result.text)
    if (message) {
      send('response.output_text.done', { item_id: messageId, output_index: message.outputIndex, content_index: 0, text: message.text, logprobs: [] })
      send('response.content_part.done', { item_id: messageId, output_index: message.outputIndex, content_index: 0, part: { type: 'output_text', text: message.text, annotations: [], logprobs: [] } })
      output[message.outputIndex] = messageItem(messageId, message.text, 'completed')
      send('response.output_item.done', { output_index: message.outputIndex, item: output[message.outputIndex] })
    }
    for (const call of calls.values()) {
      send('response.function_call_arguments.done', { item_id: `fc_${call.id}`, output_index: call.outputIndex, name: call.name, arguments: call.arguments })
      output[call.outputIndex] = functionCallItem(call, 'completed')
      send('response.output_item.done', { output_index: call.outputIndex, item: output[call.outputIndex] })
    }
    const final = { ...envelope, model: result.model ?? envelope.model, ...completedStatus(result), output, usage: mapResponseUsage(result.usage) }
    send(final.status === 'completed' ? 'response.completed' : 'response.incomplete', { response: final })
    res.end()
  })

  return router
}

import { MCP_SERVER_NAME } from './mcpBridge.js'

// The model sees a client's tools under their MCP names
// (mcp__client-tools__<name>), so earlier calls are replayed under those
// same names: a transcript that calls it "get_weather" next to a tool list
// that calls it something else reads as two different tools.
const MCP_PREFIX = `mcp__${MCP_SERVER_NAME}__`

export function extractText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return null
}

function renderMessage(message, images) {
  const { role, content, tool_calls: toolCalls, tool_call_id: toolCallId } = message

  if (role === 'system' || role === 'developer') return ''

  if (role === 'tool') {
    return `Tool result (call_id: ${toolCallId}): ${extractText(content)}\n\n`
  }

  if (role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length > 0) {
    const text = extractText(content)
    let rendered = text ? `Assistant: ${text}\n` : ''
    for (const tc of toolCalls) {
      rendered += `Assistant called tool "${MCP_PREFIX}${tc.function.name}" (call_id: ${tc.id}) with arguments: ${tc.function.arguments}\n`
    }
    return `${rendered}\n`
  }

  if (role === 'assistant') {
    const text = extractText(content)
    return text ? `Assistant: ${text}\n\n` : ''
  }

  const text = images ? extractUserText(content, images) : extractText(content)
  return text ? `User: ${text}\n\n` : ''
}

// An OpenAI image_url part is either a base64 data URI or a plain URL. Both
// map onto an Anthropic image block; a URL is passed through for the API to
// fetch itself (this server never fetches a client-named URL).
const DATA_URI_PATTERN = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/

export function parseImageUrl(url) {
  if (typeof url !== 'string') return null
  const dataUri = DATA_URI_PATTERN.exec(url)
  if (dataUri) return { type: 'base64', media_type: dataUri[1], data: dataUri[2].replace(/\s+/g, '') }
  if (/^https?:\/\/\S+$/.test(url)) return { type: 'url', url }
  return null
}

// A user message's text with each image replaced by a numbered marker, so
// the transcript still says where in the conversation each image belongs
// once the images themselves travel as separate blocks after it.
function extractUserText(content, images) {
  if (!Array.isArray(content)) return extractText(content)
  let text = ''
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      text += part.text
    } else if (part?.type === 'image_url') {
      const source = parseImageUrl(part.image_url?.url)
      if (!source) continue
      images.push(source)
      text += `${text && !/\s$/.test(text) ? ' ' : ''}[image ${images.length}]`
    }
  }
  return text
}

export function serializeHistory(messages) {
  return messages.map((message) => renderMessage(message)).join('').trimEnd()
}

// Same transcript, plus the images it refers to, in marker order. The CLI
// takes one user turn per request, so images from every turn of the history
// ride along on that single message rather than on their original turns.
export function serializeHistoryWithImages(messages) {
  const images = []
  let content = messages.map((message) => renderMessage(message, images)).join('').trimEnd()
  if (images.length > 0) {
    content += `\n\n(The ${images.length === 1 ? 'image' : `${images.length} images`} referred to above ${images.length === 1 ? 'is' : 'are'} attached below, in the same order as the [image N] markers.)`
  }
  return { content, images }
}

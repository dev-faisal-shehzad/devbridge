# Vercel AI SDK

```bash
npm install
npm start
# or:
DEVBRIDGE_URL=http://127.0.0.1:3002 npm start
```

Runs a non-streaming `generateText` call and a streaming `streamText` call
against DevBridge.

## Which provider helper to use

This example uses `createOpenAICompatible()` from
`@ai-sdk/openai-compatible`, which speaks **Chat Completions**.

Since AI SDK v5, the default helper from `@ai-sdk/openai`
(`openai('model-id')`) targets OpenAI's newer **Responses** API, even when
you point it at a custom `baseURL` — see
[vercel/ai#17944](https://github.com/vercel/ai/issues/17944). DevBridge
serves that too, at `/v1/responses`, so `createOpenAI({ baseURL, apiKey })`
works as well (`generateText`, `streamText` and a tool loop were verified
against it). The Chat Completions helper:

```js
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'

const devbridge = createOpenAICompatible({
  name: 'devbridge',
  baseURL: 'http://127.0.0.1:3000/v1',
  apiKey: 'devbridge-does-not-check-this',
  headers: { 'X-Session-Id': 'examples-vercel-ai-sdk' },
})

const { text } = await generateText({
  model: devbridge.chatModel('sonnet'),
  prompt: 'Reply with exactly one word: OK',
})
```

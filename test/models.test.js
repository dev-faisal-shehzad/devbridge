import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createModelsRouter } from '../src/routes/models.js'

describe('GET /v1/models', () => {
  it('lists the model aliases the CLI exposes via --model, in OpenAI list shape', async () => {
    const app = express()
    app.use(createModelsRouter())
    const res = await request(app).get('/v1/models')

    expect(res.status).toBe(200)
    expect(res.body.object).toBe('list')
    expect(res.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'opus', object: 'model', owned_by: 'anthropic' }),
        expect.objectContaining({ id: 'sonnet', object: 'model', owned_by: 'anthropic' }),
        expect.objectContaining({ id: 'haiku', object: 'model', owned_by: 'anthropic' }),
      ])
    )
    expect(res.body.data.every((m) => typeof m.created === 'number')).toBe(true)
  })

  it('also advertises the current full model ids, since any name the CLI accepts works', async () => {
    const app = express()
    app.use(createModelsRouter())
    const ids = (await request(app).get('/v1/models')).body.data.map((m) => m.id)
    expect(ids).toEqual(expect.arrayContaining(['fable', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('retrieves any well-formed model name, listed or not, and 404s only a malformed one', async () => {
    const app = express()
    app.use(createModelsRouter())
    for (const id of ['sonnet', 'claude-sonnet-5-5', 'opusplan', 'some-future-model-9']) {
      const found = await request(app).get(`/v1/models/${id}`)
      expect(found.status).toBe(200)
      expect(found.body).toEqual(expect.objectContaining({ id, object: 'model', owned_by: 'anthropic' }))
    }
    const missing = await request(app).get('/v1/models/not%20a%20model!')
    expect(missing.status).toBe(404)
    expect(missing.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', code: 'model_not_found', param: 'model' }))
  })
})

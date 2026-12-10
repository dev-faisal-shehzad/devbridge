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

  it('retrieves a single model by alias, and answers an unknown one with an OpenAI-shaped 404', async () => {
    const app = express()
    app.use(createModelsRouter())
    const found = await request(app).get('/v1/models/sonnet')
    expect(found.status).toBe(200)
    expect(found.body).toEqual(expect.objectContaining({ id: 'sonnet', object: 'model', owned_by: 'anthropic' }))

    const missing = await request(app).get('/v1/models/gpt-4o')
    expect(missing.status).toBe(404)
    expect(missing.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', code: 'model_not_found', param: 'model' }))
  })
})

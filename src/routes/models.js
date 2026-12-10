import { Router } from 'express'

// What `GET /v1/models` advertises, for clients that fill a model picker
// from it. This is not an allowlist: the chat endpoints pass any model name
// straight to `claude --model`, and the CLI has no command to list what it
// accepts. The aliases always resolve to the latest model of each family;
// the full ids are the current ones and need updating as new models ship.
const MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable']
const MODEL_FULL_IDS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']
const ADVERTISED_MODELS = [...MODEL_ALIASES, ...MODEL_FULL_IDS]

// Same charset the chat endpoints accept for `model` (see chatTurn.js).
const MODEL_PATTERN = /^[\w.\-:]+$/

export function createModelsRouter() {
  const router = Router()
  const created = Math.floor(Date.now() / 1000)

  router.get('/v1/models', (_req, res) => {
    res.json({
      object: 'list',
      data: ADVERTISED_MODELS.map((id) => ({ id, object: 'model', created, owned_by: 'anthropic' })),
    })
  })

  // Any well-formed name is answered, listed or not: whether the account
  // can actually use it is only known once a turn runs, and a 404 here for
  // a name the chat endpoints would accept would be a false negative.
  router.get('/v1/models/:id', (req, res) => {
    if (!MODEL_PATTERN.test(req.params.id)) {
      return res.status(404).json({
        error: { message: `The model '${req.params.id}' does not exist`, type: 'invalid_request_error', param: 'model', code: 'model_not_found' },
      })
    }
    res.json({ id: req.params.id, object: 'model', created, owned_by: 'anthropic' })
  })

  return router
}

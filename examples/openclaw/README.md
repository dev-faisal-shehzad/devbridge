# OpenClaw

[OpenClaw](https://docs.openclaw.ai) is a self-hosted gateway that connects
chat channels (WhatsApp, Telegram, Discord, ...) to LLM providers and
tools. Unlike the other examples here, there's no script to run — you
register DevBridge as a **custom model provider** in OpenClaw's own
config, the same way you'd register any other OpenAI-compatible backend.

## Applying the config

[`devbridge.patch.json5`](devbridge.patch.json5) is a ready-to-apply
config patch. Validate it first, then apply it:

```bash
openclaw config patch --file ./devbridge.patch.json5 --dry-run   # validate only
openclaw config patch --file ./devbridge.patch.json5             # apply
openclaw config validate                                          # confirm
```

Then try a real turn through it:

```bash
openclaw agent --local --model devbridge/sonnet --message "Reply with exactly one word: OK"
```

## Optional: a stable session id

OpenClaw's generic `openai-completions` adapter sends no `X-Session-Id`.
DevBridge no longer needs one — each request then runs under a generated
session of its own — but every call shows up as a separate `anon-…` row in
the DevBridge dashboard.

To group them under one name, use the provider's own static `headers`
field, which OpenClaw sends on every request to that provider:


```json5
devbridge: {
  baseUrl: "http://127.0.0.1:3000/v1",
  apiKey: "devbridge-does-not-check-this",
  api: "openai-completions",
  headers: { "X-Session-Id": "openclaw-devbridge" },
  models: [{ id: "sonnet", name: "DevBridge (Claude Sonnet, plain chat)" }],
}
```

Requests that share a session id run one at a time (a second one sent
while the first is in flight gets a `503` with `Retry-After`). If
OpenClaw's different chats should run concurrently, give each provider
entry, or each agent's model override, its own `X-Session-Id` value — or
leave the header out.

## Referencing the model

A provider's models aren't used automatically — `agents.defaults.model.primary`
(or a per-agent `--model` override) selects one by `"<providerId>/<modelId>"`,
matching the provider id and the `models[].id` entry in the config above:

```json5
agents: { defaults: { model: { primary: "devbridge/sonnet" } } }
```

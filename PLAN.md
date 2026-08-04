# pi-smart-compaction architecture

## Goal

Enhance Pi 0.83's native compaction lifecycle without owning compaction timing.

The extension provides:

- An optional configured model and reasoning effort for Pi's portable summary.
- Pi built-in compaction as the single local fallback.
- An optional OpenAI Responses compaction v2 artifact for `openai`/`openai-responses` and `openai-codex`/`openai-codex-responses` requests, including custom base URLs.

## Non-goals

- Mid-turn or tool-result compaction.
- Extension-owned threshold checks.
- Shadow checkpoints or synthetic continuation prompts.
- Provider overrides, custom WebSocket transports, or stored-response continuation.
- Remote-only compaction state.

## Native lifecycle

The extension registers `session_before_compact` and receives Pi's prepared branch snapshot.

```text
Pi triggers manual, threshold, or overflow compaction
  -> eligible OpenAI/Codex remote sidecar starts unless the request has custom focus
  -> configured local target exists and differs from built-in target
       -> public compact() succeeds: return CompactionResult
       -> failure: return undefined
  -> otherwise return undefined
  -> Pi built-in compaction runs when the hook returned undefined
```

An aborted request returns `{ cancel: true }` and never starts another fallback.

`session_compact` is retained only to bind a successful pending remote artifact to the exact native `CompactionEntry`. This is necessary because Pi may create the portable summary after the extension delegates to built-in compaction. Remote work starts in parallel with local compaction, has no extension-defined deadline, and follows Pi's cancellation signal.

## Canonical and optional representations

Every committed compaction has Pi's normal portable `CompactionResult`. It remains authoritative for session reconstruction, model switching, forks, trees, exports, and remote failure.

A compatible OpenAI or Codex compaction may additionally have:

```ts
interface RemoteCompactionAttachment {
  implementation: "responses_compaction_v2";
  compactionEntryId: string;
  coverageThroughEntryId: string;
  provider: string;
  api: string;
  model: string;
  baseUrl?: string;
  replacementHistory: unknown[];
}
```

The attachment is valid only when it binds to the latest formal compaction on the active branch and its provider, API, and model match the current model. The attachment entry itself may live outside the active branch, allowing branches that share the compaction prefix to reuse it. A newer formal compaction or a foreign-provider assistant turn is a replay barrier.

## Request replay

For a valid attachment, `before_provider_request` replaces the provider input with:

```text
remote replacement history + compatible messages after checkpoint coverage
```

The rewritten request removes `previous_response_id` and uses `store:false`. Replay errors do not change artifact state: the extension does not classify them, retry them, or fall back automatically. A later compatible request reuses the same artifact.

## Configuration

`~/.pi/agent/compaction.json` contains two optional fields:

```json
{
  "model": "provider/model",
  "reasoningEffort": "low"
}
```

Pi's own settings remain the only automatic trigger configuration. Unreadable files, malformed JSON, and invalid field values are warned once per session and treated as no override. A well-formed but unavailable target silently delegates to Pi built-in compaction.

## Failure matrix

| Failure | Result |
|---|---|
| Configured target resolution, auth, or request | Delegate once to Pi built-in compaction |
| Remote request or artifact validation failure | Commit local summary without an attachment |
| Latest-compaction or remote identity mismatch | Keep the original local provider payload |
| Remote replay request or stream failure | Preserve the attachment; a later compatible request reuses it |
| Focused manual compaction | Use the focused local summary without a remote attachment |
| User cancellation | Cancel the compaction |

## Compatibility

Old `pi-smart-compaction-shadow` entries remain readable but are ignored. Existing formal remote attachments remain compatible.

## Validation

Required checks:

- Typecheck, unit tests, and smoke loading.
- Native formal compaction through a configured target.
- Configured failure handoff to Pi built-in without extension retry loops.
- Exact remote attachment correlation and repeated reuse after replay errors.
- Real-provider automatic and manual compaction for OpenAI/Codex and ordinary providers.
- PiFlow, pi-goal, and pi-smart-compaction coexistence without autonomous smart-compaction work.

# pi-smart-compaction implementation plan

> This is the historical design record for the original MVP. For current installation, configuration, and user-facing behavior, see the [README](README.md). [`package.json`](package.json) owns release metadata and scripts; the repository tree owns the current file inventory.

## 1. Project goal

`pi-smart-compaction` will be a pure external Pi extension targeting Pi 0.83.x.

Users install it directly from GitHub:

```bash
pi install git:github.com/<owner>/pi-smart-compaction
```

The extension has one unified compaction model:

> Every successful compaction has a canonical local Pi summary. OpenAI and Codex may additionally have an optional Responses compaction v2 representation that is preferred only while it is compatible and valid.

The extension must provide:

1. Mid-turn compaction before any LLM request, including the request after a large tool result.
2. An optional independent model and reasoning effort for local compaction.
3. Pi's current model and built-in compaction behavior as the fallback.
4. Optional OpenAI/Codex Responses compaction v2 in parallel with local compaction.
5. Standard Pi `CompactionEntry` persistence for every formalized checkpoint.
6. Fail-open behavior. Extension failure must not break the normal Pi agent flow.

## 2. Core mental model

### 2.1 Canonical local representation

Every provider uses local Pi compaction:

```text
Pi preparation
  -> configured compaction model, when configured
  -> Pi compact() structured summary
  -> portable CompactionResult
```

The local result is authoritative for:

- Standard Pi context reconstruction.
- Non-OpenAI providers.
- Model switching.
- Tree, fork, resume and export fallback.
- Remote endpoint failure or artifact incompatibility.

No formal compaction may contain only a placeholder summary.

### 2.2 Optional native representation

For a supported OpenAI or Codex Responses model only:

```text
canonical local compaction
  + optional Responses compaction v2 artifact
```

The remote artifact is an optimized request representation. It does not replace the local summary stored by Pi.

When the current model and branch are compatible:

```text
provider request uses remote replacement history
```

Otherwise:

```text
provider request remains Pi's normal local summary context
```

### 2.3 Checkpoint invariant

A committed checkpoint always satisfies:

```ts
interface SmartCompactionCheckpoint {
  local: CompactionResult;
  remote?: RemoteCompactionAttachment;
}
```

A remote artifact may fail independently. A local result must exist before a checkpoint is considered valid.

## 3. MVP scope

### Included

- Pi 0.83.x public extension hooks.
- Node.js `>=22.19.0`.
- `context` hook for mid-turn shadow compaction.
- `agent_settled` formalization.
- `session_before_compact` for manual, threshold and overflow compaction.
- Configured local model and reasoning effort.
- Current working model fallback during mid-turn compaction.
- Pi built-in fallback during formal compaction.
- Direct OpenAI Responses compaction v2.
- OpenAI Codex Responses compaction v2.
- Portable local summary for every formal checkpoint.
- Branch-aware shadow checkpoints and remote attachments.
- Resume/reload reconstruction.
- Conservative model switch, fork and tree fallback to local context.
- Unit, RPC E2E and opt-in live tests.

### Explicitly excluded from the MVP

- A second threshold or ratio configuration.
- `context_management` request injection.
- Custom summarization prompts.
- Legacy `/responses/compact` support.
- Azure OpenAI support.
- Unverified OpenAI-compatible proxies.
- A custom provider implementation.
- A custom WebSocket stack.
- A general policy engine or capability registry.
- Remote-only formal compaction entries.
- UI configuration screens.
- Background daemons or long-lived workers.
- Automatic migration of arbitrary third-party compaction formats.

The reference repository's provider override, custom WebSocket transport, threshold configuration and standalone portable-summary prompt will not be copied into the MVP.

## 4. Configuration

### 4.1 Extension configuration

Path:

```text
~/.pi/agent/compaction.json
```

Format:

```json
{
  "model": "google/gemini-3.5-flash",
  "reasoningEffort": "low"
}
```

Both fields are optional. No `version`, threshold or enabled field is added.

Supported effort values:

```text
off
minimal
low
medium
high
xhigh
max
```

Semantics:

- Empty or missing config:
  - Mid-turn local compaction uses the current working model and current thinking level.
  - Formal compaction returns `undefined` and lets Pi use its built-in current-model path.
- Only `model`:
  - Use that model.
  - Inherit and clamp the current session effort.
- Only `reasoningEffort`:
  - Use the current model with that effort.
- Both:
  - Use the selected model and selected effort.
- Missing model, missing auth, unsupported effort or request failure:
  - Follow the fallback rules in section 9.

Config parse errors are warned once per session and treated as an empty config.

### 4.2 Pi settings are the only threshold authority

Load merged settings with the public `SettingsManager` using:

- `ctx.cwd`.
- `ctx.isProjectTrusted()`.
- Global and trusted project settings.

Only these Pi settings control automatic compaction:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

Trigger rule:

```text
contextTokens > contextWindow - reserveTokens
```

`keepRecentTokens` controls both:

- The local Pi cut point.
- The recent user-message budget retained beside a remote artifact.

`compaction.enabled=false` disables automatic mid-turn detection and automatic settled checks. Manual `/compact` remains available, matching Pi behavior.

## 5. Package structure

Keep the package small:

```text
pi-smart-compaction/
├── package.json
├── package-lock.json
├── tsconfig.json
├── README.md
├── LICENSE
├── PLAN.md
├── src/
│   ├── index.ts
│   ├── config.ts
│   ├── preparation.ts
│   ├── local-compaction.ts
│   ├── remote-compaction.ts
│   ├── checkpoint.ts
│   ├── openai.ts
│   └── state.ts
├── scripts/
│   └── smoke.mjs
├── test/
│   ├── config.test.ts
│   ├── local-compaction.test.ts
│   ├── checkpoint.test.ts
│   ├── remote-compaction.test.ts
│   └── request-rewrite.test.ts
└── tests/
    └── live/
        └── compaction-rpc-live.ts
```

Responsibilities:

| File | Responsibility |
|---|---|
| `src/index.ts` | Register hooks and connect the modules. No compaction algorithms. |
| `src/config.ts` | Parse `compaction.json`, load Pi settings and resolve configured models. |
| `src/preparation.ts` | Pi 0.83-aligned mid-turn preparation adapter and token estimation. |
| `src/local-compaction.ts` | Run configured-model Pi `compact()` and current-model mid-turn fallback. |
| `src/remote-compaction.ts` | Responses v2 conversion, request, SSE parsing, artifact validation and reconstruction. |
| `src/checkpoint.ts` | Save, find, validate, replay and formalize shadow checkpoints and remote attachments. |
| `src/openai.ts` | Strict model detection and provider payload rewrite. |
| `src/state.ts` | Small per-session mutex, pending remote operation and continuation baselines. |

Do not split files further until a file has two clearly independent responsibilities.

## 6. Package manifest

Initial package metadata:

```json
{
  "name": "pi-smart-compaction",
  "version": "0.1.0",
  "private": false,
  "type": "module",
  "description": "Mid-turn Pi compaction with configurable local models and optional OpenAI Responses compaction v2.",
  "license": "MIT",
  "keywords": [
    "pi-package",
    "pi-extension",
    "compaction",
    "openai",
    "codex"
  ],
  "engines": {
    "node": ">=22.19.0"
  },
  "pi": {
    "extensions": ["./src/index.ts"]
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-coding-agent": "*"
  }
}
```

Development dependencies will pin Pi packages to `0.83.x` for deterministic typechecking and tests. Runtime dependencies should remain empty unless implementation exposes a concrete need.

Scripts:

```json
{
  "scripts": {
    "typecheck": "tsc --noEmit",
    "smoke": "node --experimental-strip-types ./scripts/smoke.mjs",
    "test:unit": "node --experimental-strip-types --test ./test/*.test.ts",
    "test": "npm run typecheck && npm run test:unit && npm run smoke",
    "test:live": "node --experimental-strip-types ./tests/live/compaction-rpc-live.ts"
  }
}
```

## 7. Public API constraint

The runtime implementation must use:

- Package-root exports from `@earendil-works/pi-coding-agent`.
- Package-root exports from Pi peer packages when required.
- Public extension hooks.
- Native `fetch`.

It must not import files through installed `dist/` paths.

Pi 0.83 exports `compact()`, `findCutPoint()`, `estimateTokens()`, `shouldCompact()`, `buildSessionContext()` and related helpers from the package root, but it does not export the complete `prepareCompaction()` pipeline from the root. Therefore `src/preparation.ts` will contain a small 0.83-aligned adapter instead of importing an internal file.

The adapter may reproduce only the missing preparation steps:

- Find the previous formal or shadow summary boundary.
- Call public `findCutPoint()`.
- Build `messagesToSummarize`.
- Build `turnPrefixMessages` for split turns.
- Set `previousSummary`.
- Set `firstKeptEntryId`.
- Merge cumulative read and modified file lists.

Summary generation itself always uses public Pi `compact()`.

## 8. Mid-turn request-boundary flow

Register:

```ts
pi.on("context", handleContextBoundary);
```

The hook runs before every LLM request, after any complete tool batch and injected steering message.

### 8.1 Processing steps

```text
context event
  -> load Pi settings
  -> find the current branch's valid shadow checkpoint
  -> build effective local context
  -> estimate effective context tokens
  -> shouldCompact()
  -> acquire per-session mutex
  -> re-read branch and recheck threshold
  -> prepare one immutable branch snapshot
  -> run local and optional remote compaction
  -> validate the source leaf is unchanged
  -> append shadow checkpoint
  -> return provider-appropriate messages
```

### 8.2 Effective context

Without a shadow:

```text
effective context = event.messages
```

With a shadow:

```text
effective local context =
  local compaction summary
  + retained entries from firstKeptEntryId
  + entries added after the shadow checkpoint
```

Threshold estimation must use this effective context, not the full history already replaced by the shadow summary.

### 8.3 Token estimation

Align with Pi's current approach:

1. Find the latest valid assistant usage in the effective message list.
2. Use `calculateContextTokens()` for that usage.
3. Add `estimateTokens()` for messages after that assistant response.
4. Use `shouldCompact()` with the active model context window and Pi settings.

No tokenizer dependency is introduced.

### 8.4 Local execution

For every provider, local compaction is mandatory before committing a new shadow:

```text
configured local override exists (model and/or effort)
  -> public Pi compact(preparation, resolved model, resolved effort)

configured attempt fails
  -> public Pi compact(preparation, current model, current effort)

current-model attempt fails
  -> keep previous effective context and continue the request
```

Calling public `compact()` here does not write a session entry and does not abort the current tool loop.

Never call `ctx.compact()` inside the `context` hook. Pi's formal method aborts the active agent operation before compacting.

### 8.5 Optional remote execution

If the current model is strictly eligible for Responses compaction v2, start remote and configured local work concurrently:

```ts
const [localAttempt, remoteAttempt] = await Promise.allSettled([
  runLocalCompaction(),
  runRemoteCompactionV2(),
]);
```

If the configured local attempt fails, run the current-model local fallback after the parallel pair resolves. A successful remote result is retained while that fallback runs.

Commit rules:

| Local | Remote | Mid-turn result |
|---|---|---|
| success | success | Save local + remote shadow. Compatible OpenAI/Codex uses remote. |
| success | failure | Save local-only shadow. |
| failure | success | Try current-model local. Save both only if it succeeds. |
| failure | failure | Try current-model local. Save local-only if it succeeds. |
| all local attempts fail | any | Do not save a new shadow. Continue with the previous effective context. |

Remote-only shadow checkpoints are not allowed.

### 8.6 Parallel tool batches

The `context` event occurs only before the next model request, so the extension does not compact between sibling tool results. The session mutex protects against retries or transport fallback causing duplicate work.

## 9. Formal compaction and fallback

Register:

```ts
pi.on("session_before_compact", handleBeforeCompact);
pi.on("session_compact", handleAfterCompact);
```

This pipeline serves:

- Manual `/compact`.
- Pi threshold compaction.
- Overflow recovery.
- `agent_settled` shadow formalization.

### 9.1 Existing shadow promotion

If the current branch contains a valid, unformalized shadow and there are no new custom instructions:

```text
return shadow.local as CompactionResult
remember shadow.remote as pending attachment
```

No summary or remote request is repeated.

If `/compact <focus>` supplies custom instructions, do not promote an older shadow. Run a fresh local compaction using `event.preparation`.

For the MVP, focused manual compaction is local-only. Responses compaction v2 has no validated equivalent for Pi's focused summary instructions, so remote optimization is skipped rather than silently ignoring the user's focus.

### 9.2 Fresh formal compaction with configured local model

For an eligible OpenAI/Codex model, start the optional remote request immediately from the same branch snapshot.

Then:

```text
configured local override exists (model and/or effort)
  -> resolve the configured model, or the current model for effort-only config
  -> run public Pi compact() with event.preparation
  -> success: return { compaction: localResult }
  -> non-abort failure: return undefined
  -> abort: return { cancel: true }

no configured local override
  -> return undefined
```

Returning `undefined` is the official handoff to Pi. Pi then runs its built-in compaction once with the current model and the same preparation.

Do not call `ctx.compact()` from `session_before_compact`.

Do not call current-model `compact()` inside this formal hook and then return `undefined` on failure. That would cause duplicate current-model requests. Current-model fallback belongs to Pi here.

### 9.3 Preserving optional remote work across built-in fallback

The optional remote request is stored as one pending per-session operation:

```ts
interface PendingFormalRemote {
  sourceLeafId: string | null;
  reason: "manual" | "threshold" | "overflow";
  promise: Promise<RemoteResult | undefined>;
}
```

This allows:

```text
remote request starts
  ||
configured local fails or is absent
  -> return undefined
  -> Pi built-in local compaction runs
```

On `session_compact`, if the completed local compaction matches the pending source branch:

1. Await the already-running remote promise.
2. Validate the artifact and model identity.
3. Append a custom remote attachment bound to `event.compactionEntry.id`.
4. Clear pending state.

If remote fails, append nothing. The standard local `CompactionEntry` is already valid.

This avoids both duplicate built-in requests and post-hoc mutation of Pi's append-only `CompactionEntry`.

If a formal compaction fails and `session_compact` never fires, pending state is overwritten by the next compaction attempt and cleared on `agent_settled` or `session_shutdown`. No timer or background cleanup service is needed.

### 9.4 Abort semantics

Abort is not a normal fallback condition:

```text
event.signal.aborted
  -> return { cancel: true }
```

Otherwise a user cancellation could cause the extension to hand control back to Pi, which would start another summary request.

## 10. Shadow persistence and formalization

### 10.1 Shadow entry

Persist mid-turn state with:

```ts
pi.appendEntry("pi-smart-compaction-shadow", checkpoint);
```

Suggested data:

```ts
interface ShadowCheckpoint {
  sourceLeafId: string | null;
  coverageThroughEntryId: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  estimatedTokensAfter?: number;
  usage?: Usage;
  details?: {
    readFiles?: string[];
    modifiedFiles?: string[];
  };
  localModel: {
    provider: string;
    model: string;
    reasoningEffort: string;
  };
  remote?: RemoteCompactionData;
}
```

No schema version is included in the MVP. Unknown or malformed entries are ignored.

A shadow is valid only when:

- It is on `ctx.sessionManager.getBranch()`.
- It is newer than the latest formal `CompactionEntry`.
- Its coverage entry is still an ancestor of the current leaf.
- Its `firstKeptEntryId` remains on the branch.

### 10.2 Settled formalization

Register:

```ts
pi.on("agent_settled", handleAgentSettled);
```

At settlement:

1. Re-read Pi settings and active branch.
2. If a valid unformalized shadow exists, call `ctx.compact()`.
3. Otherwise perform one final threshold check because the final assistant response may have crossed the threshold without another `context` event.
4. Call `ctx.compact()` only when needed.

Use one `formalizationInFlight` flag per session and clear it from `onComplete` and `onError`.

If Pi already created a newer formal compaction during its own run-end lifecycle, the old shadow is stale and no action is taken.

Formalization may cause a conservative remote replay reset. The MVP prioritizes correctness over preserving a continuation baseline across the metadata transition from shadow to formal entry.

## 11. Remote attachment

Persist successful formal remote state with:

```ts
pi.appendEntry("pi-smart-compaction-remote", attachment);
```

Suggested data:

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
  usage?: Usage;
}
```

The remote attachment is optional and does not enter ordinary LLM context.

Lookup rule:

1. Read only the active branch.
2. Find the latest formal `CompactionEntry`.
3. Find the latest `pi-smart-compaction-remote` entry bound to that exact compaction ID.
4. Ignore older attachments.
5. A newer local-only compaction is a hard barrier that invalidates every older remote artifact.

Remote usage is retained in the attachment. The MVP does not attempt to mutate Pi's local compaction usage after `session_compact` or add a second accounting layer.

## 12. Responses compaction v2

### 12.1 Strict eligibility

Attempt remote only for known direct identities:

```text
provider=openai
api=openai-responses
host=api.openai.com or default direct OpenAI URL
```

or:

```text
provider=openai-codex
api=openai-codex-responses
host=chatgpt.com or default Codex backend URL
```

Do not assume that every OpenAI-compatible provider supports v2.

No startup capability probe is needed. The actual request is the capability check:

- Success with exactly one valid `compaction` item enables the optional result for that checkpoint.
- 400, 404, 422, malformed output or network failure means local-only.
- 401 or 403 is an auth failure for that attempt, not a permanent unsupported marker.

### 12.2 Reference implementation reuse

Adapt the known-working pieces from `refs/pi-openai-server-compaction/`:

Keep and update:

- Pi message to Responses item conversion.
- Tool-call and tool-result pairing.
- `compaction_trigger` request construction.
- Direct OpenAI and Codex endpoint selection.
- Codex identity and account headers.
- SSE parsing.
- Exact-one-compaction-item validation.
- Opaque artifact persistence.
- Branch reconstruction logic.
- Live RPC test patterns.

Do not copy:

- `generatePortableSummary()`.
- Any extension-specific summary prompt.
- `context_management`.
- `thresholdRatio`, `compactThreshold` or `resolveCompactThreshold()`.
- Provider override registration.
- Custom WebSocket classes.
- Benchmark artifacts into the new package.
- Legacy v1 endpoint handling.

The reference targets Pi 0.80.x. All imported types and lifecycle assumptions must be revalidated against the installed Pi 0.83.x public API.

### 12.3 Remote request

The v2 request uses:

```text
normal Responses endpoint
+ current model
+ converted effective history
+ trailing { type: "compaction_trigger" }
+ current system instructions
+ active tool definitions
+ current reasoning/text request shape when available
+ store: false for the compaction request
+ include reasoning.encrypted_content
```

The remote request runs against the same immutable branch snapshot used by local preparation.

The returned replacement history contains:

```text
recent real user messages within Pi keepRecentTokens
+ exactly one opaque compaction item
```

Never persist an artifact if the stream is incomplete or contains zero or multiple compaction items.

## 13. Provider request rewrite and prompt cache

Register:

```ts
pi.on("before_provider_request", handleProviderRequest);
pi.on("message_end", rejectFailedRemoteReplay);
```

### 13.1 Selection

Remote replay is allowed only when all of these match the attachment or shadow:

- Provider.
- API type.
- Model ID.
- Normalized base URL.
- Current active branch and latest compaction ID.
- No newer incompatible formal compaction.
- No intervening foreign-provider assistant turn.

Any uncertainty keeps the original Pi local payload unchanged.

### 13.2 First request after remote activation

The first rewritten request must establish a new full boundary:

```text
input = remote replacement history + compatible post-checkpoint tail
delete previous_response_id
```

Do not combine the artifact with the old response ID. Live experiments showed that doing so can make processed input approach the size of the old chain plus the compacted input.

### 13.3 Subsequent requests

The MVP deliberately avoids stored-response continuation. While a compatible remote artifact is active, every request sends:

```text
remote replacement history + complete compatible post-checkpoint tail
```

The extension rebuilds that explicit history deterministically from the active branch. Every rewritten request:

- Sets `store:false`.
- Deletes `previous_response_id`.
- Keeps the opaque artifact and accumulated tail in a stable order.
- Falls back to Pi's local summary payload if compatibility or branch validation fails.

This is simpler than maintaining response IDs or a custom delta transport and still permits ordinary provider prompt caching on stable full prefixes.

### 13.4 Direct OpenAI

For direct OpenAI:

- Keep `store:false`.
- Never combine an activated artifact with an old `previous_response_id`.
- Use Pi's normal HTTP transport.
- Defer stored-response continuation to a later version unless it has a concrete advantage over ordinary prompt caching.

This avoids changing provider-side retention semantics.

### 13.5 Codex

For OpenAI Codex:

- Keep `store:false`.
- Do not implement a custom WebSocket manager.
- Send the complete explicit remote history through Pi 0.83's built-in Codex transport.
- Reject a remote checkpoint after an HTTP or terminal stream failure so the next request uses canonical local context.

### 13.6 Expected cache behavior

Each actual remote compaction introduces one new prompt boundary:

```text
old prompt cache
  -> first full remote replay and cache rebuild
  -> later full requests reuse stable cached prefixes
```

The first request after compaction may report no cache read. Live validation should warm the new prefix and inspect several later turns. Cache usage is an efficiency observation, not the correctness signal for remote replay.

Reload, model switch, tree navigation or request-shape changes may require another conservative full replay.

## 14. Lifecycle behavior

### `session_start`

- Clear ephemeral mutex and continuation baselines.
- Scan the active branch.
- Restore the newest valid shadow, formal compaction and matching remote attachment.

### `model_select`

- Clear continuation baselines.
- Keep local context valid.
- Use remote only if the full new identity matches.

### `session_before_switch`, `session_before_fork`, `session_before_tree`

- Clear ephemeral continuation state.
- Do not block the operation.

### `session_tree`

- Re-scan only the active branch.
- If no matching remote attachment exists, use local context.

### `session_compact`

- Bind a successful pending remote result to the new local compaction ID.
- Invalidate older shadows.
- Clear formalization state.

### `session_shutdown`

- Clear in-memory state.
- No background resource should remain open.

### Foreign-provider turns

If another provider completes a turn after a remote checkpoint, switching back must not silently omit that work. The MVP takes the conservative route:

```text
foreign-provider assistant exists after checkpoint
  -> disable old remote replay
  -> use canonical local context
```

A later local and remote compaction can establish a new dual checkpoint.

## 15. Failure matrix

| Location | Failure | Behavior |
|---|---|---|
| Config load | Missing or malformed file | Treat as empty config; warn once for malformed content. |
| Mid-turn custom local | Model/auth/effort/request failure | Retry local with current model and current effort. |
| Mid-turn current-model local | Failure | Keep prior effective context and continue the LLM request. |
| Mid-turn remote | Any failure | Save and use local-only shadow. |
| Mid-turn local fails, remote succeeds | All local attempts fail | Discard remote result; do not create remote-only shadow. |
| Formal custom local | Non-abort failure | Return `undefined`; Pi built-in handles local compaction once. |
| Formal custom local | Abort | Return `{ cancel: true }`; do not start built-in fallback. |
| Formal remote | Failure or unsupported | Complete local compaction normally. |
| Formal remote succeeds, custom local fails | Pi built-in succeeds | Bind the already-running remote result to the built-in local entry. |
| Formal Pi built-in | Failure | Do not persist pending remote; Pi reports its normal error. |
| Remote stream | Malformed or incomplete | Ignore remote result; local remains valid. |
| Request rewrite | Identity mismatch | Keep original local payload. |
| Request rewrite | Prefix/shape mismatch | Full remote replay or local payload; never partial rewrite. |
| Remote artifact | Rejected on replay | Clear remote runtime state and retry through local Pi context when safe. |
| All extension paths | Failure | Normal Pi agent behavior continues. |

## 16. Implementation sequence

### Phase 1: Repository and package scaffold

- Create `package.json`, `tsconfig.json`, `.gitignore`, MIT license and test scripts.
- Add a minimal `src/index.ts` that loads under `pi -e .`.
- Verify installation from a local path before adding compaction logic.

Exit criterion:

```text
npm test
pi -e . -p "reply ok"
```

both succeed.

### Phase 2: Formal local replacement

- Implement config parsing and model resolution.
- Implement `session_before_compact` using official `event.preparation`.
- Handle custom model success, failure, abort and Pi built-in handoff.
- Cover manual, threshold and overflow reasons.

Exit criteria:

- Configured model creates the formal Pi summary.
- Invalid configured model calls Pi built-in exactly once.
- Abort does not trigger fallback.

### Phase 3: Mid-turn local shadow

- Implement token estimation and preparation adapter.
- Add `context` threshold detection.
- Add custom-model and current-model fallback.
- Persist and replay branch-aware local shadow.
- Add per-session mutex.
- Formalize at `agent_settled`.

Exit criterion:

```text
tool result crosses threshold
  -> next request already sees compacted context
  -> same agent run continues
  -> formal CompactionEntry appears only after settlement
```

### Phase 4: Optional remote generation

- Adapt v2 transport and conversion from the reference repository.
- Add strict direct-provider eligibility.
- Run remote in parallel with local.
- Persist pending remote result as an attachment after formal local compaction.
- Add fake endpoint tests before live testing.

Exit criteria:

- Remote success never changes the local summary.
- Remote failure never changes local compaction success.
- Unsupported providers never receive a remote request.

### Phase 5: Remote replay and continuation

- Add active-branch attachment lookup.
- Add first full replay with old continuation removed.
- Add exact provider-input suffix handling.
- Add direct OpenAI stored-response continuation.
- Preserve Pi's built-in Codex transport.
- Add lifecycle invalidation.

Exit criteria:

- First post-compaction request uses the artifact without the old response chain.
- Later stable requests resume continuation.
- Any mismatch falls back to local payload.

### Phase 6: Packaging and live validation

- Add README installation, configuration, data handling and limitations.
- Run direct OpenAI and Codex live RPC tests.
- Test installation from a real GitHub URL or a temporary Git repository using Pi's git package path.
- Tag `v0.1.0` only after live tests pass.

## 17. Testing plan

### 17.1 Unit tests

#### Configuration

- Missing and empty config.
- Model-only config.
- Effort-only config.
- Full config.
- Malformed JSON.
- Unknown model.
- Missing auth.
- Effort clamp and unsupported effort fallback.

#### Threshold and preparation

- Exact threshold boundary.
- `enabled=false` automatic behavior.
- Current model context window.
- Repeated compaction.
- Previous summary merge.
- Split turn.
- Tool call and tool-result boundary.
- Cumulative read/modified file tracking.

#### Local routing

- Configured model success.
- Configured model failure followed by current-model mid-turn success.
- Mid-turn total failure returns unchanged context.
- Formal configured-model failure returns `undefined`.
- Formal abort returns `{ cancel: true }`.
- No duplicate current-model formal call.

#### Remote protocol

- Strict direct OpenAI classification.
- Strict Codex classification.
- Azure and proxy rejection.
- Endpoint and header construction.
- `compaction_trigger` placement.
- SSE completion.
- Zero, one and multiple artifact validation.
- Remote usage parsing.
- Retained user budget from Pi settings.

#### Checkpoint state

- Latest shadow on active branch.
- Formal compaction invalidates old shadow.
- Tree before and after shadow.
- Remote attachment bound to exact local compaction.
- New local-only compaction invalidates old remote attachment.
- Malformed custom entries ignored.

#### Request rewrite

- Every replay removes the old previous ID and keeps `store:false`.
- Local fallback payload remains byte-for-byte unchanged on mismatch.
- The complete remote history and compatible tail are rebuilt deterministically.
- Request-shape change resets replay state.
- Foreign-provider turn disables old remote replay.
- Artifact plus old response ID is never emitted.

### 17.2 Offline RPC E2E

Use a deterministic fake provider or intercepted `fetch` to test:

1. A tool result pushes context over threshold inside one agent run.
2. The next request sees the shadow summary.
3. Parallel tool results cause one compaction only.
4. Mid-turn compaction failure does not block the next request.
5. `agent_settled` promotes the shadow.
6. Pi's own run-end compaction does not duplicate promotion.
7. Manual `/compact` uses configured local model.
8. Custom local failure hands off once to built-in.
9. Overflow retains Pi's retry behavior.
10. Remote success and failure matrix.
11. Model switch, tree, fork, reload and resume local fallback.
12. At a 10K threshold, one agent run performs 2 to 12 sequential oversized tool stages, crosses a shadow compaction before every next request, and finishes without a synthetic user continuation.

### 17.3 Live tests

Live tests require explicit environment opt-in and existing Pi auth.

#### Direct OpenAI

- Remote v2 success.
- Artifact persisted and replayed.
- Hidden-state recall after compaction.
- Replays have no old response ID and keep `store:false`.
- Later full requests recover ordinary cache reads from stable prefixes.
- HTTP fallback remains functional.

#### OpenAI Codex

- Remote v2 success through the Codex backend.
- Built-in Codex transport remains active.
- First request is a new full boundary.
- Later stable full requests recover ordinary prompt-cache reads.
- A 10K long-loop case continues through repeated tool calls and remote compactions in the same agent run.
- Resume replays the persisted artifact.

#### Non-OpenAI provider

- No remote endpoint call.
- Configured local model still compacts.
- Switching away from a remote checkpoint uses the local summary.

### 17.4 Package installation

Before release, verify:

```bash
pi install git:github.com/<owner>/pi-smart-compaction
pi list
pi -p "reply ok"
pi remove git:github.com/<owner>/pi-smart-compaction
```

Also verify project-local installation with `pi install -l`.

## 18. Acceptance criteria

The MVP is complete when all of the following are true:

1. Pi settings are the only source of automatic threshold behavior.
2. A large tool result can trigger compaction before the next request in the same agent run.
3. Every successful shadow and formal checkpoint has a real local Pi summary.
4. Configured local model success replaces Pi's default summarizer.
5. Configured local model failure falls back without duplicate current-model calls.
6. Formal failure returns control to Pi built-in compaction.
7. OpenAI/Codex remote v2 runs only for verified direct identities.
8. Remote work is optional and never blocks a valid local result.
9. Compatible requests prefer a valid remote artifact.
10. Incompatible or uncertain requests use the local Pi payload unchanged.
11. A remote artifact is never sent with the old response chain.
12. The first remote replay establishes a new boundary and later stable requests can rebuild continuation.
13. Resume, model switch, tree and fork never select a remote artifact from the wrong branch.
14. Extension errors do not terminate the normal Pi agent flow.
15. The package installs from GitHub with `pi install` and requires no manual build step.

## 19. Five implementation hazards to guard first

1. **Confusing `compact()` with `ctx.compact()`**
   - Public `compact()` generates a result and is safe for mid-turn shadow work.
   - `ctx.compact()` aborts the current agent operation and is only safe for settled formalization.

2. **Duplicating Pi's built-in fallback**
   - In `session_before_compact`, custom failure must return `undefined`.
   - Do not call the current model first and then return `undefined`.

3. **Sending an artifact with the old `previous_response_id`**
   - This can process both the old chain and compacted input, defeating compaction.

4. **Using a hand-built suffix when Pi already serialized the payload**
   - Reuse the exact suffix from the actual provider payload and require prefix parity.

5. **Selecting state outside the active branch**
   - Every shadow and remote lookup must use `getBranch()`, the latest formal compaction ID and exact model identity.

## 20. Delivery definition

The initial release should be small and operational:

- One extension.
- One two-field config file.
- One local compaction algorithm, Pi's public `compact()`.
- One optional remote protocol, Responses compaction v2.
- One branch-aware shadow type.
- One remote attachment type.
- No provider override or custom transport.

Anything beyond this scope should be added only after the MVP exposes a concrete repeated need.

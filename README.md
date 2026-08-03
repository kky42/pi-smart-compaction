# pi-smart-compaction

Smart compaction for Pi 0.83+: keep long tool-call loops running, use native OpenAI/Codex remote compaction, and choose a dedicated local compaction model.

## Three advantages

### 1. Compaction between tool calls

Compaction runs before every model request. When a tool result crosses Pi's threshold, the next request uses compacted context without ending the agent run or adding a synthetic continuation. A live E2E completed 10 oversized tool stages and 10 mid-run compactions from one user message.

### 2. Native OpenAI and Codex remote compaction

Eligible direct OpenAI and Codex providers prefer Responses compaction v2. If it fails or becomes incompatible, the local Pi summary remains available as the fallback.

### 3. A dedicated local compaction model

Use a separate model and reasoning effort for local summaries while keeping Pi's built-in prompt and public `compact()`. Mid-run failures retry the working model; formal failures fall back to Pi.

## Install

Install the extension directly from its GitHub repository:

```bash
pi install git:github.com/kky42/pi-smart-compaction
```

## Configure

Pi's existing `compaction.enabled`, `reserveTokens`, and `keepRecentTokens` settings remain authoritative; the extension adds no threshold settings.

To choose a dedicated local compaction model or reasoning effort, create `~/.pi/agent/compaction.json`:

```json
{
  "model": "deepseek/deepseek-v4-flash",
  "reasoningEffort": "high"
}
```

Both fields are optional. Omitted values inherit the current session settings and are clamped to the target model. The same local route applies to `/compact`; supported OpenAI/Codex remote compaction is automatic.

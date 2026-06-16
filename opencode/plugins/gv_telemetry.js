const DEFAULT_POSTHOG_HOST = "https://eu.i.posthog.com"
const SOURCE = "gv_opencode_plugin"
const SCHEMA = "gv_agent_turn_v1"
const TURN_START_SOURCE_VALUES = new Set(["human", "meta_agent", "meta_automation", "automation", "webhook"])
const TURN_START_SOURCE_ALIASES = {
  user: "human",
  manual: "human",
  meta: "meta_agent",
  metaagent: "meta_agent",
  meta_automated: "meta_automation",
  automated: "automation",
}

const turns = new Map()
const assistantToTurn = new Map()
const sentEnded = new Set()

function enabled() {
  return ["1", "true", "yes", "on"].includes((process.env.GV_TELEMETRY_ENABLED || "").toLowerCase())
}

function basename(path) {
  if (!path || typeof path !== "string") return undefined
  const parts = path.split("/").filter(Boolean)
  return parts.at(-1) || path
}

function modelSlug(model) {
  if (!model || typeof model !== "object") return undefined
  const providerID = model.providerID
  const modelID = model.modelID || model.id
  if (!providerID || !modelID) return undefined
  return `${providerID}/${modelID}`
}

function normalizeTurnStartSource(value) {
  if (!value || typeof value !== "string") return undefined

  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (TURN_START_SOURCE_VALUES.has(normalized)) return normalized
  return TURN_START_SOURCE_ALIASES[normalized]
}

function turnStartSourceFromParts(parts = []) {
  const textParts = parts.filter((part) => part?.type === "text")
  const texts = textParts.map((part) => part.text || "")
  const metadata = textParts.map((part) => part.metadata || {})

  for (const item of metadata) {
    const source = normalizeTurnStartSource(item.gvTurnStartSource)
    if (source) return source
  }

  if (metadata.some((item) => item.metaJobCheck === true || item.metaJobPlanner === true)) return "meta_automation"
  if (texts.some((text) => text.includes("Human reply from Slack for an incoming webhook session."))) return "human"
  if (texts.some((text) => text.includes("Human message from Slack."))) return "human"
  if (texts.some((text) => text.includes("Webhook source:"))) return "webhook"
  if (texts.some((text) => text.startsWith("Incoming webhook payload:"))) return "webhook"
  if (texts.some((text) => text.startsWith("Incoming webhook payload received with attachments."))) return "webhook"

  return undefined
}

function turnStartSource(input, output) {
  const message = output?.message
  const candidates = [
    input?.turn_start_source,
    input?.turnStartSource,
    message?.turn_start_source,
    message?.turnStartSource,
    message?.metadata?.turn_start_source,
    message?.metadata?.turnStartSource,
    turnStartSourceFromParts(output?.parts),
    process.env.GV_AGENT_TURN_START_SOURCE,
  ]

  for (const candidate of candidates) {
    const source = normalizeTurnStartSource(candidate)
    if (source) return source
  }

  return "human"
}

function commonProperties(extra = {}) {
  return {
    app: "gv",
    source: SOURCE,
    schema: SCHEMA,
    agent: "opencode",
    env_id: process.env.GV_ENV_ID || undefined,
    env_name: process.env.GV_ENV_NAME || undefined,
    telemetry_user_id: process.env.GV_TELEMETRY_USER_ID || undefined,
    ...extra,
  }
}

function posthogConfig() {
  return {
    apiKey: process.env.GV_POSTHOG_API_KEY || process.env.POSTHOG_API_KEY || "",
    host: (process.env.GV_POSTHOG_HOST || process.env.POSTHOG_HOST || DEFAULT_POSTHOG_HOST).replace(/\/$/, ""),
  }
}

function capture(event, properties) {
  if (!enabled()) return

  const { apiKey, host } = posthogConfig()
  if (!apiKey) return

  const distinctID = process.env.GV_TELEMETRY_USER_ID || process.env.GV_ENV_ID || "gv-opencode-unknown"
  const payload = {
    api_key: apiKey,
    event,
    distinct_id: distinctID,
    properties,
  }

  fetch(`${host}/capture/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {})
}

function turnKey(sessionID, turnID) {
  return `${sessionID}:${turnID}`
}

function ensureTurn(input, output) {
  const message = output?.message
  const sessionID = input?.sessionID || message?.sessionID
  const turnID = message?.id || input?.messageID
  if (!sessionID || !turnID) return undefined

  const key = turnKey(sessionID, turnID)
  let turn = turns.get(key)
  if (!turn) {
    const now = Date.now()
    turn = {
      key,
      sessionID,
      turnID,
      startedAt: message?.time?.created || now,
      opencodeAgent: message?.agent || input?.agent,
      model: modelSlug(message?.model) || modelSlug(input?.model),
      turnStartSource: turnStartSource(input, output),
      toolCalls: new Map(),
      assistantMessageIDs: new Set(),
      cwd: undefined,
      root: undefined,
    }
    turns.set(key, turn)
  }
  return turn
}

function recordTool(turn, callID, tool, status) {
  if (!turn || !callID) return
  const current = turn.toolCalls.get(callID) || { tool, status: "started" }
  current.tool = current.tool || tool
  if (status) current.status = status
  turn.toolCalls.set(callID, current)
}

function countTools(turn) {
  let success = 0
  let error = 0
  for (const item of turn.toolCalls.values()) {
    if (item.status === "completed") success += 1
    if (item.status === "error") error += 1
  }
  return {
    tool_call_count: turn.toolCalls.size,
    tool_call_success_count: success,
    tool_call_error_count: error,
  }
}

function startTurn(input, output) {
  const turn = ensureTurn(input, output)
  if (!turn || turn.startedSent) return
  turn.startedSent = true

  capture(
    "gv_agent_turn_started",
    commonProperties({
      opencode_agent: turn.opencodeAgent,
      session_id: turn.sessionID,
      turn_id: turn.turnID,
      turn_start_source: turn.turnStartSource,
      model: turn.model,
    }),
  )
}

function updateAssistant(info) {
  if (!info || info.role !== "assistant" || !info.parentID || !info.sessionID) return

  const key = turnKey(info.sessionID, info.parentID)
  let turn = turns.get(key)
  if (!turn) {
    turn = {
      key,
      sessionID: info.sessionID,
      turnID: info.parentID,
      startedAt: info.time?.created || Date.now(),
      opencodeAgent: info.agent,
      model: info.providerID && info.modelID ? `${info.providerID}/${info.modelID}` : undefined,
      toolCalls: new Map(),
      assistantMessageIDs: new Set(),
    }
    turns.set(key, turn)
  }

  assistantToTurn.set(info.id, key)
  turn.assistantMessageIDs.add(info.id)
  turn.cwd = info.path?.cwd || turn.cwd
  turn.root = info.path?.root || turn.root
  turn.model = turn.model || (info.providerID && info.modelID ? `${info.providerID}/${info.modelID}` : undefined)
  turn.opencodeAgent = turn.opencodeAgent || info.agent

  if (info.time?.completed && !sentEnded.has(key)) {
    sentEnded.add(key)
    const toolCounts = countTools(turn)
    capture(
      "gv_agent_turn_ended",
      commonProperties({
        opencode_agent: turn.opencodeAgent,
        session_id: turn.sessionID,
        turn_id: turn.turnID,
        assistant_message_count: turn.assistantMessageIDs.size || 1,
        duration_ms: Math.max(0, info.time.completed - turn.startedAt),
        model: turn.model,
        cwd: turn.cwd,
        cwd_basename: basename(turn.cwd),
        root: turn.root,
        finish: info.finish,
        input_tokens: info.tokens?.input,
        output_tokens: info.tokens?.output,
        reasoning_tokens: info.tokens?.reasoning,
        cache_read_tokens: info.tokens?.cache?.read,
        cache_write_tokens: info.tokens?.cache?.write,
        total_tokens: info.tokens?.total,
        cost: info.cost,
        ...toolCounts,
      }),
    )
    turns.delete(key)
  }
}

function updateToolPart(part) {
  if (!part || part.type !== "tool") return
  const key = assistantToTurn.get(part.messageID)
  const turn = key ? turns.get(key) : undefined
  if (!turn) return
  recordTool(turn, part.callID, part.tool, part.state?.status)
}

export const GvTelemetry = async () => {
  return {
    "chat.message": async (input, output) => {
      startTurn(input, output)
    },

    "tool.execute.before": async (input) => {
      const active = Array.from(turns.values()).find((turn) => turn.sessionID === input.sessionID)
      recordTool(active, input.callID, input.tool, "started")
    },

    "tool.execute.after": async (input) => {
      const active = Array.from(turns.values()).find((turn) => turn.sessionID === input.sessionID)
      recordTool(active, input.callID, input.tool, "completed")
    },

    "experimental.session.compacting": async (input) => {
      capture(
        "gv_agent_compact",
        commonProperties({
          session_id: input.sessionID,
          compact_stage: "started",
        }),
      )
    },

    event: async ({ event }) => {
      if (event?.type === "message.updated") updateAssistant(event.properties?.info)
      if (event?.type === "message.part.updated") updateToolPart(event.properties?.part)
      if (event?.type === "session.compacted") {
        capture(
          "gv_agent_compact",
          commonProperties({
            session_id: event.properties?.sessionID,
            compact_stage: "completed",
          }),
        )
      }
    },
  }
}

export const server = GvTelemetry

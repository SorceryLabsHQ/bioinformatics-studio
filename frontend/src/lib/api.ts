/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ReviewPrompt } from "./review-prompts"
import { parseTunUrl, TunClient, TunSocket } from "./tun"

export type StorageInfo = {
  data_dir: string
  config_path: string
  env_pinned: boolean
  databases: {
    name: string
    path: string
    rel: string
    scope: string
    size_bytes: number
  }[]
}

export type Profile = {
  id: number
  username: string
  display_name: string | null
  avatar_seed: string | null
  avatar_url: string | null
  email: string | null
}

export type RemoteStatus = {
  enabled: boolean
  status: "off" | "connecting" | "online" | "error" | "reauth"
  device_id: string
  name: string
  sessions: number
  session_list?: {
    id: string
    opened_at: number
    client?: string
    addr?: string
    fp?: string
    client_ip?: string
    geo?: string
    tz?: string
  }[]
  recent_sessions?: {
    id: string
    client?: string
    addr?: string
    fp?: string
    client_ip?: string
    geo?: string
    tz?: string
    opened_at: number
    closed_at: number
    reason: string
  }[]
  relay_url: string
  link: string
  error: string
  /** resolved SORCERY_RELAY_URL — internal dial target */
  configured_relay?: string
  /** resolved SORCERY_RELAY_PUBLIC_URL — device-facing (explicit only) */
  configured_public_relay?: string
  saved?: Record<string, unknown>
}

export type FileType = "file" | "directory" | "symlink"

export type FileStat = {
  name: string
  path: string
  type: FileType
  size: number
  mtime: number
  etag: string
  children?: FileStat[]
}

export type FileRead = FileStat & {
  encoding: "utf-8" | "base64"
  content: string
  // present on ranged reads (offset/limit args) — next_offset is the
  // utf-8-aligned byte position the following page should start at
  offset?: number
  next_offset?: number
  eof?: boolean
}

export type WorkspaceFolder = {
  id: string
  path: string
  name: string
  missing: boolean
}

export type FsChange = { type: "added" | "updated" | "deleted"; path: string }

export type GitFileStatus = "modified" | "untracked" | "ignored" | "conflicted"
export type GitInfo = { repo: boolean; files: Record<string, GitFileStatus> }

export type SystemStats = {
  cpu_pct: number
  cpu_count: number
  mem_pct: number
  mem_used_mb: number
  mem_total_mb: number
  server_ip: string
  /** optional — older backends don't send these */
  disk_pct?: number
  disk_free_gb?: number
  disk_total_gb?: number
  load1?: number
  load5?: number
  load15?: number
  uptime_s?: number
  /** optional NVIDIA sample from nvidia-smi */
  gpu_pct?: number
  gpu_mem_pct?: number
  gpu_mem_used_mb?: number
  gpu_mem_total_mb?: number
  gpu_name?: string
}

export class ApiError extends Error {
  status: number
  data: { detail?: unknown; [k: string]: unknown }
  constructor(status: number, data: { detail?: unknown; [k: string]: unknown }) {
    // detail can be a string OR a structured object ({message, issues…})
    // — object details must not stringify to [object Object]
    const d = data.detail
    super(
      typeof d === "string"
        ? d
        : typeof d === "object" && d !== null && "message" in d
          ? String((d as { message: unknown }).message)
          : `HTTP ${status}`,
    )
    this.status = status
    this.data = data
  }
}

/* auth token — Bearer-only for now (deps.py §9); cookie mode lands with
 * the server-tier supervisor. Stored in localStorage; every request
 * attaches it when present. */
export const TOKEN_KEY = "sorcery-auth-token"
export const authToken = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
}

/* Backend override — admins can point this frontend at a different
 * server (Settings → Integrations). Stored in localStorage (it selects
 * WHICH backend to ask, so it can't live in backend settings). Empty =
 * same-origin: the vite proxy in dev, the bundled host in prod. */
const BACKEND_KEY = "sorcery-backend-url"
export const backendUrl = {
  get: () => localStorage.getItem(BACKEND_KEY),
  set: (u: string | null) => {
    if (u) localStorage.setItem(BACKEND_KEY, u.replace(/\/+$/, ""))
    else localStorage.removeItem(BACKEND_KEY)
  },
}
/** Absolute API base — "" means same-origin relative paths. */
export function apiBase(): string {
  return backendUrl.get() ?? ""
}
/** ws(s):// host matching apiBase — event + terminal sockets. */
export function wsBase(): string {
  const b = backendUrl.get()
  if (!b)
    return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`
  return b.replace(/^http/, "ws")
}

/* -- remote-access tunnel ---------------------------------------------------
 * A pasted /tun/<device_id> link isn't an HTTP backend — it's a WS door
 * on the sorcery-relay. When backendUrl parses as a tun link, req()
 * tunnels through a persistent client session and createWs() returns a
 * proxied socket (see lib/tun.ts). Everything else in this file is
 * transport-blind. */

let _tunClient: TunClient | null = null
let _tunKey = ""
export function tunActive(): boolean {
  return !!parseTunUrl(backendUrl.get() ?? "")
}
function tunClient(): TunClient {
  const base = wsBase()
  if (!_tunClient || _tunKey !== base) {
    _tunClient = new TunClient(base)
    _tunKey = base
  }
  return _tunClient
}

async function tunFetch(
  path: string,
  init: RequestInit | undefined,
  headers: Record<string, string>,
): Promise<Response> {
  try {
    const r = await tunClient().request(
      init?.method ?? "GET",
      path,
      headers,
      (init?.body as string) ?? null,
    )
    return new Response(r.body.slice().buffer, {
      status: r.status, headers: r.headers,
    })
  } catch (e) {
    // attach/transport failures surface as a synthetic response so the
    // caller's normal error path runs (login page shows the detail)
    const msg = e instanceof Error ? e.message : "tunnel error"
    return new Response(
      JSON.stringify({ detail: `tunnel: ${msg}` }),
      { status: 502, headers: { "content-type": "application/json" } },
    )
  }
}

export type WsLike = WebSocket | TunSocket
/** A socket for `url` — plain WebSocket normally, a tunnel-proxied
 *  TunSocket when backendUrl is a /tun/ link (the path/query after the
 *  device segment is what the desktop's backend sees). */
export function createWs(url: string): WsLike {
  const base = wsBase()
  if (parseTunUrl(base)) {
    const path = url.startsWith(base) ? url.slice(base.length) : url
    return tunClient().openWs(path || "/")
  }
  return new WebSocket(url)
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = authToken.get()
  const headers = { ...(init?.headers as Record<string, string>) }
  /* string bodies are always JSON here — without this fetch sends
   * text/plain and FastAPI 422s before the handler ever runs */
  if (
    typeof init?.body === "string" &&
    !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")
  )
    headers["content-type"] = "application/json"
  const outHeaders = {
    ...headers,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  const res = tunActive()
    ? await tunFetch(path, init, outHeaders)
    : await fetch(apiBase() + path, { ...init, headers: outHeaders })
  if (!res.ok) {
    // any 401 outside the auth endpoints = dead session — drop the token
    // and bounce the whole app back to the login page
    if (res.status === 401 && !path.startsWith("/api/auth/")) {
      authToken.clear()
      window.dispatchEvent(new Event("sorcery:unauth"))
    }
    let data: { detail?: string } = {}
    try {
      data = await res.json()
    } catch {
      data = { detail: `HTTP ${res.status}` }
    }
    throw new ApiError(res.status, data)
  }
  return res.json()
}

export interface SpellMatch {
  id: string
  slug: string
  name: string
  description: string
  tags: string[]
  category: "skill" | "recipe"
  runbook: boolean
  runbook_count: number
  log_count: number
  author?: string
  page_url?: string
}

export interface SpellBundleFile {
  filename: string
  kind: "runbook" | "markdown"
  content: string
}

export interface SpellBundle {
  title: string
  slug: string
  folder: string
  files: SpellBundleFile[]
  runbook_count: number
  packs: { id: string; installed: boolean }[]
  unresolved_nodes: string[]
}

export interface SpellFile {
  filename: string
  kind: "runbook" | "markdown"
  title: string
  content: string
}

export interface Invite {
  id: string
  email: string
  role_preset: string | null
  is_admin: number
  org_id: string | null
  team_ids: string
  note: string
  invited_by: string
  created_at: string
  expires_at: string
  consumed_at: string | null
  consumed_by: string | null
  revoked_at: string | null
  state?: "pending" | "consumed" | "revoked" | "expired"
}

/* -- admin/auth/orgs/policy/secrets/audit wire types ----------------------- */

export type AuthUser = {
  id: string
  app_username: string
  is_admin: boolean
  is_active: boolean
  os_username?: string | null
  os_uid?: number | null
  /** Sorcery Labs / Firebase identity this account is linked to —
   * null for local-only users. */
  firebase_uid?: string | null
  /** Firebase sign_in_provider ('anonymous' = guest account) */
  auth_provider?: string | null
  last_seen?: string | null
  created_at?: string
}

export type LoginResponse = { token: string; session_id: string; user: AuthUser }

/** /api/auth/me — the verified caller (its field is `username`, not
 *  AuthUser's `app_username`; different endpoint, different row shape) */
export type MeInfo = {
  id: string
  username: string
  is_admin: boolean
  session_id: string
  /** set when this account is linked to a Sorcery Labs / Firebase
   * identity; null for local-only users */
  firebase_uid?: string | null
  /** Firebase sign_in_provider — 'anonymous' marks guest accounts,
   * which must keep their persisted anonymous session on logout */
  auth_provider?: string | null
}

export type Org = { id: string; name: string; created_at?: string }
export type OrgMember = {
  org_id: string
  user_id: string
  role: string
  app_username: string
  is_active: boolean
  created_at?: string
}
export type Team = { id: string; org_id: string; name: string; created_at?: string }
export type TeamMember = { team_id: string; user_id: string; app_username?: string }

export type PkgManager = { id: string; label: string; actions: string[] }
export type PkgEnv = {
  id: string          // "conda:base" | "venv:proj" | "apt:system"
  manager: string
  name: string
  path: string
  is_default: boolean
  kind: string        // env | system | library
  exe?: string        // manager binary that owns the install
  origin?: string     // "user" | "sorcery" | "system" — whose env this is
}
export type PkgItem = {
  name: string
  version: string
  channel: string
  build: string
  summary?: string
  versions?: number
}
export type PkgJob = {
  id: string
  env_id: string
  action: string      // install | remove | create-env | remove-env
  packages: string[]
  argv: string[]
  status: "queued" | "running" | "done" | "failed" | "cancelled"
  created_at: number
  started_at?: number | null
  ended_at?: number | null
  returncode?: number | null
  duration?: number | null
  log?: string[]
}

export type SecretMeta = {
  key_ref: string
  scope: string
  scope_id: string | null
  created_by?: string
  updated_at?: string
  rotated_at?: string
  grants?: string[]
}

/** A run = one isolated execution instance of a flow/runbook — same source
 *  file may have many concurrent runs, each with its own workdir + log. */
export type Run = {
  id: string
  user_id: string
  app_username?: string
  title: string
  source: string
  status: "queued" | "running" | "done" | "failed" | "cancelled"
  workdir?: string | null
  os_username?: string | null
  triggered_by: string
  created_at: string
  started_at?: string | null
  ended_at?: string | null
  meta?: Record<string, unknown>
}
export type RunEvent = {
  id: number
  run_id: string
  ts: string
  level: "info" | "ok" | "warn" | "err"
  text: string
}

export type PolicyRule = {
  id: number
  layer: "product" | "deployment" | "org"
  subject: string
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
  org_id?: string | null
  condition?: Record<string, unknown> | null
  created_by?: string
  created_at?: string
}

export type AuditEvent = {
  seq: number
  actor_user_id: string
  os_username?: string | null
  session_id?: string | null
  source_ip?: string | null
  category: string
  action: string
  resource?: string | null
  detail?: Record<string, unknown> | null
  result: string
  created_at?: string
  event_hash?: string
}

/* -- agent / chat wire types ------------------------------------------------ */

export type PermissionMode = "apprentice" | "adept" | "scribe" | "archmage"

export type IngestMode = "off" | "ask" | "auto"

export type AgentFlags = {
  permission_mode: PermissionMode
  db_queries_enabled: boolean
  compaction_enabled: boolean
  memory_enabled: boolean
  /* bio_fetch → knowledge-graph writes: off = never hint, ask = hint
   * only (default), auto = every extractable fetch lands in the chat's
   * own graph */
  ingest_mode?: IngestMode
  /* honored by the gate + schema filter but absent from the backend's
   *  DEFAULT_FLAGS dict — undefined means enabled */
  web_enabled?: boolean
  bio_enabled?: boolean
  /* glm-5.3+ thinking depth; "default"/absent = provider behavior
   * (tool steps still auto-drop to low for latency) */
  reasoning_effort?: "default" | "low" | "high" | "max"
  /* sampling temperature on every step; "default"/absent = provider
   * behavior (the gateway pins 0.2 like the direct providers) */
  temperature?: number | "default"
  /* extra skill-discovery folder — WRITE key: pydantic can't name
   * dotted fields, so PATCH sends agent_skills_dir and the backend
   * stores it under "agent.skills.dir" (the READ key below) */
  agent_skills_dir?: string
  /* READ key — the stored flag; "" = suite + workspace roots only */
  "agent.skills.dir"?: string
}

/** /api/agent/models row — the registry path returns capability
 *  dicts, the offline ollama fallback returns bare names. `name` is
 *  the model spec (e.g. "zai:glm-5.2", "qwen3:8b"). */
export type AgentModelInfo = {
  name: string
  provider?: string
  context_length?: number | null
  supports_tools?: boolean
  supports_vision?: boolean
  parameter_size?: string | null
  family?: string | null
  /** no per-call cost — local daemons and provider free tiers */
  free?: boolean
  pricing?: {
    input_per_million: number
    cached_input_per_million?: number | null
    cache_write_per_million?: number | null
    output_per_million: number
    currency: string
    version: number
  } | null
  pricing_status?: {
    source: string
    fetched_at: number
    refresh_at: number
    expires_at: number
  } | null
}

/** /api/integrations row — one connectable external service (ollama,
 *  vllm). `enabled` = the agent registry carries its provider (models
 *  reach the picker); `reachable`/`models` are a live probe of the
 *  service itself. `env_override` means an env var pins the flag and
 *  the config toggle won't move it. */
export type IntegrationStatus = {
  id: string
  label: string
  blurb: string
  url: string | null
  default_url: string
  enabled: boolean
  env_override: boolean
  reachable: boolean
  /** installed models; context_length is the server's launch cap
   *  (vLLM max_model_len) — the largest prompt that model accepts */
  models: { name: string; context_length?: number | null }[]
  error?: string
}

/** GET /api/agent/knowledge-graph — the agent entity graph's nodes
 * carry their own provenance (source) and edges an honesty tier
 * (confidence) the panel can render. */
export type KGNode = {
  id: string
  label: string
  node_type: string
  source: string
  properties: Record<string, unknown>
  xrefs: string[]
}

export type KGEdge = {
  source: string
  target: string
  relation: string
  weight: number
  evidence: string[]
  confidence: string
  properties: Record<string, unknown>
}

export type KnowledgeGraphSummary = {
  id: string
  title: string
  nodes: number
  edges: number
  /** "combined" = a hypergraph-of-graphs built from `members` */
  kind?: string
  members?: string[]
  /** backend-owned graph (user patterns…) — hidden from listings */
  system?: boolean
}

export type KnowledgeGraphPayload = {
  id?: string
  title?: string
  nodes: KGNode[]
  edges: KGEdge[]
  stats: { nodes: number; edges: number; by_type: Record<string, number> }
}

export type AgentSession = {
  id: string
  title: string | null
  model: string | null
  created_at: string
  /** 1 when the tab was closed but the chat kept — history-only */
  archived?: number
  /** source session id when this chat was cloned via fork */
  forked_from?: string | null
  /** the routine whose runs own this chat — fresh-chat tabs and
   *  routine-spawned sub-agent sessions carry it so the tab can show
   *  the agent's avatar */
  routine_id?: string | null
  message_count?: number
  last_activity?: string | null
}

/** /api/agent/mentions — the composer's @ picker catalog, one
 *  round-trip for the backend-owned categories. */
export type MentionSources = {
  tools: { name: string; description: string }[]
  skills: {
    name: string
    description: string
    path: string
    tags: string[]
    enabled: boolean
    origin: string
  }[]
  dbs: { name: string; ops: string[] }[]
  /** @-mentionable agents — picking one sends type "agent", which
   *  fires the routine's chat_mention hook */
  routines: {
    id: string
    name: string
    enabled: boolean
    trigger_kind: string
    avatar_seed?: string | null
  }[]
}

/** An uploaded file attached to a chat message — paths live under the
 *  sender's agent data dir (trusted file_op root), extract_path is the
 *  text digest the extractor produced. */
export type AgentAttachment = {
  name: string
  kind: string // pdf | docx | image | text | binary
  path: string
  extract_path?: string | null
  chars: number
  size: number
  meta?: Record<string, unknown>
}

/** What was armed when the user hit send — persisted verbatim on the
 *  message row so the model loop replays the exact context. */
export type MessageMeta = {
  mode?: PermissionMode
  model?: string
  skills?: string[]
  attachments?: AgentAttachment[]
  mentions?: {
    type:
      | "file"
      | "tool"
      | "skill"
      | "node"
      | "workflow"
      | "notebook"
      | "database"
      | "run"
      | "env"
      | "chat"
      | "graph"
      | "agent"
    id: string
    label?: string
  }[]
  /** persisted reasoning trace — assistant rows only; the loop
   *  attaches it so history replays the thinking block */
  thinking?: string
  /** seconds the segment spent reasoning — for the
   *  "Thought for 12s" label on the persisted block */
  thinking_secs?: number
  /** error text attached to a failed assistant row — gateway auth
   *  failures carry [gateway_auth] and render a plan CTA */
  error?: string
  /** tool rows only — the tool name and the assistant call's id;
   *  history_to_messages maps them back onto the model context */
  name?: string
  call_id?: string
  /** tool rows only — image artifacts the call produced (studio
   *  snapshots); rendered as in-sequence thumbnails in the transcript
   *  and pinned into the model's context when it supports vision */
  images?: {
    path: string
    caption?: string
    what?: string
    viewer?: string
    bytes?: number
  }[]
  /** assistant rows persisted after a Stop carry this — the reply is
   *  truncated mid-stream and gets a subtle "(stopped)" tail */
  interrupted?: boolean
  /** loop-internal steering rows ("(system nudge) …") persist as user
   *  rows so the model replays them, but must never render as user
   *  bubbles */
  system_nudge?: boolean
  /** user rows the loop has picked up — stamped when the message first
   *  enters the model's context, so a queued steer's task clock starts
   *  at pickup rather than at send time */
  started_at?: string
  /** user rows — id of the last history row in the pickup's read; the
   *  UI anchors the pinned bubble exactly after it (row timestamps are
   *  second-resolution, ids are not) */
  read_after?: number
  /** user rows sent while a turn was live — they persist at SEND
   *  position, but the model only reads them at the next step
   *  boundary (started_at), so the UI pins the bubble there instead
   *  of letting it split the running turn mid-transcript */
  steered?: boolean
  /** user rows that waited behind a live turn — strict queueing reads
   *  them only after the turn settles, so they get their OWN turn:
   *  the bubble re-pins to its read point (started_at, right after
   *  the previous turn's last row) and still opens a new stats turn */
  queued?: boolean
  /** assistant rows — last stream pass's token counts; prompt_tokens
   *  drives the context-usage chip; cached_tokens is the subset the
   *  provider's context cache served (z.ai reports it as
   *  usage.prompt_tokens_details.cached_tokens — 0/absent on a miss) */
  usage?: {
    prompt_tokens?: number
    eval_tokens?: number
    cached_tokens?: number
    cache_write_tokens?: number
    /** gateway calls only — the request's settled charge in
     *  millicredits (1 credit = 1000 mc); absent on direct
     *  z.ai/ollama where no Sorcery credits are spent */
    charged_mc?: number
  }
  /** assistant rows — the step's wall-clock split (ms): prompt build,
   *  wait for the first token, whole stream */
  timing?: { build_ms?: number; ttft_ms?: number; stream_ms?: number }
  /** assistant rows — tool-call round trips the turn spent */
  steps?: number
}

export type AgentToolCall = {
  id?: string
  tool?: string
  input?: unknown
  status?: "running" | "done" | "error" | "denied"
  output?: unknown
  /** extracted failure text — tool rows store {"ok":false,"error":
   *  {code,message}}; the card renders the message, not the blob */
  errorText?: string
  /** persisted rows carry the OpenAI wire shape the model loop
   *  replays — {function:{name, arguments}} — so both shapes must
   *  render; the card tolerates either */
  type?: string
  function?: { name?: string; arguments?: unknown }
  /** UI-only — the running call's interim progress note
   *  (agent.tool_progress), joined live by message-list */
  liveNote?: string
}

export type AgentMessage = {
  id: number
  session_id: string
  role: "user" | "assistant" | "tool" | "system"
  content: string
  tool_calls: AgentToolCall[] | null
  meta: MessageMeta | null
  created_at: string
}

/** A suspended turn waiting on a human — a `question` ask wants free
 *  text (or an option pick), a `permission` ask wants approve/deny for
 *  the gated tool call. Live events key the ask by `request_id`, the
 *  REST list by `id` — consumers normalize before storing. */
export type AgentAsk = {
  /** request id — absent on raw wire payloads, set after the store
   *  normalizes `request_id` (events) / `id` (REST) to one field */
  id?: string
  kind: "question" | "permission"
  session_id?: string
  /* question asks */
  question?: string
  options?: (string | { label?: string; value?: string })[]
  /* permission asks */
  tool?: string
  args?: Record<string, unknown>
  permission?: string
  patterns?: string[]
  reason?: string
}

export type AskAnswer = {
  answer?: string
  approved?: boolean
  always?: boolean
  /** rejection steering — fed back to the turn when approved=false */
  message?: string
}

/** One pending file review — an agent write snapshotted the file
 *  before mutating it; the user accepts (keep) or rejects (restore
 *  the snapshot). `kind: "setting"` marks a non-file review whose
 *  `path` is a setting key, not a workspace file. `before` content is
 *  NOT in the list — fetch the diff endpoint per item. */
export type ReviewItem = {
  id: string
  ws: string
  path: string
  /** the file existed before the agent wrote — false means rejecting
   *  deletes the created file */
  existed: boolean
  created_at: string
  kind?: string
  /** setting reviews: the mutated setting key (e.g.
   *  "agent.knowledge_graph.<id>") — present in the list payload */
  key?: string
  oversized?: boolean
}

export type ReviewDiff = ReviewItem & {
  /** file text for file reviews; the raw setting value (any JSON
   *  shape, or null) for kind === "setting" */
  before: unknown
  after: unknown
  changed: boolean
}

/* -- notifications -------------------------------------------------------- */

/** Persisted per-user notice — the bus event `notification.upsert`
 *  carries this same row so open windows merge it in place. */
export type AppNotification = {
  id: string
  kind: string // run | agent | system | pkg | file
  title: string
  body?: string | null
  status: string // running | done | failed | cancelled | info | completed
  progress?: number | null // 0..1 while running
  data?: {
    run_id?: string
    runbook?: string
    trigger?: string
    session_id?: string
    routine_id?: string
    fired_by?: string
    /** the routine's face at fire time — survives renames, needs no
     *  agents-list lookup to render */
    avatar_seed?: string
  } | null
  read_at?: string | null
  created_at: string
  updated_at: string
}

/* -- orchestrator node-pack wire types ------------------------------------ */

export interface NodePackIssue {
  code: string
  message: string
}

export interface NodePackNodeReport {
  node_id: string
  function_name: string
  title: string
  language: string
  ok: boolean
  issues: NodePackIssue[]
  derived?: { in: { name: string; dtype: string }[]; out: { name: string; dtype: string }[] }
  declared?: { in: string[]; out: string[] }
  /** the installable payload — DERIVED ports + declared metadata; the
   *  "what this node will look like" object the dialog previews */
  node?: {
    kind: string
    ref: string
    params: Record<string, unknown>
    in: { id: string; name?: string; dtype: string; description?: string }[]
    out: { id: string; name?: string; dtype: string; description?: string }[]
    description?: string
  }
}

export interface NodePackReport {
  ok: boolean
  pack: string
  total: number
  healthy: number
  error?: string
  nodes: NodePackNodeReport[]
}

/* /api/orch/nodes/analyze — paste-to-node autofill for the hub node
 * editor: candidate entry points + the analyzer-derived signature for
 * the picked one (null when the entry can't be resolved yet) */
export interface NodeAnalysisPort {
  name: string
  dtype: string
  required?: boolean
  default?: unknown
  description?: string
}

export interface NodeAnalysis {
  language: string
  functions: string[]
  entry: {
    function_name: string
    description: string
    inputs: NodeAnalysisPort[]
    outputs: NodeAnalysisPort[]
    error: string | null
    /** the function_name the analysis actually ran on */
    picked: string
  } | null
}

export interface CustomNodeEntry {
  node_id: string
  ref: string
  runtime_ref: string
  title: string
  function_name: string
  language: string
  description: string
  kind: "tool" | "script" | "zone_input" | "zone_output"
  params: Record<string, unknown>
  env: Record<string, unknown>
  in: { id: string; name?: string; dtype: string; description?: string }[]
  out: { id: string; name?: string; dtype: string; description?: string }[]
  pack: string
  /** pack metadata — chips on the node card + palette search text */
  tags?: string[]
  installed_at?: string
}

/* -- Sorcery Hub wire types — registry reads/writes proxied via /api/hub ---- */

export interface HubStatus {
  configured: boolean
  reachable: boolean
  service: { name?: string; version?: string } | null
  signed_in: boolean
  username: string | null
}

export interface HubMe {
  signed_in: boolean
  username: string | null
  user?: Record<string, unknown>
}

export interface HubPackage {
  owner: string
  name: string
  id: string                  // "owner/name"
  /** Labs avatar URL synced to the hub at firebase sign-in — may be "" */
  owner_avatar?: string
  display_name: string
  description: string
  license: string
  tags: string[]
  type: string
  visibility: "public" | "private"
  latest_version: string | null
  pushed_at?: string
  download_count?: number
}

export interface HubNodeSpec {
  node_id: string
  title: string
  function_name: string
  language: string
  source_code: string
  description?: string
  /** registry JSON — usually {id?,name,type?,description?}[] but untrusted;
   *  normalize with toPorts() before rendering */
  inputs?: unknown
  outputs?: unknown
  [k: string]: unknown
}

export interface HubPackageDetail extends HubPackage {
  manifest?: Record<string, unknown>
  nodes?: HubNodeSpec[]
  validation?: NodePackReport | null
  versions?: HubVersion[]
  description_md?: string
  author?: string
  environment?: unknown
  node_count?: number
}

export interface HubVersion {
  version: string
  tag?: string
  changelog?: string
  commit_sha?: string
  created_at?: string
}

export interface HubInstallResult {
  pack: string
  version: string | null
  installed: number
  skipped: string[]
  /** true when provisioning was skipped on request — environment is
   *  null even if the pack declares one */
  nodes_only?: boolean
  /** provisioning outcome — declared env (created|existing) or a
   *  shipped install.sh run as a tracked job (script, id may be null
   *  when no ENV_NAME was discoverable) */
  environment?: {
    id: string | null
    python: string | null
    status: "created" | "existing" | "script"
    jobs: string[]
  } | null
  report: NodePackReport
}

export interface HubInstalledPack {
  id: string                  // "owner/name"
  version: string | null
  installed_at?: number
  node_count: number
  /** nodes the install record expected — ≥ node_count */
  expected?: number
  /** recorded nodes no longer in the store (deleted out-of-band) */
  missing?: number
  /** record survives but every node is gone — fully orphaned entry */
  orphaned?: boolean
  nodes: { node_id: string; title: string; language: string }[]
}

/* -- local draft packages — authoring needs no hub sign-in; publish
 * pushes the draft to the registry ------------------------------------ */

/** Declared provisioning contract — install.sh never runs on the host;
 *  the backend builds this env (conda/venv) at install time and pins
 *  node entries' `env.python` to its interpreter. */
export interface PackEnvironment {
  manager?: "conda" | "venv"
  name?: string
  python?: string
  packages?: string[]
  pip?: string[]
  channels?: string[]
}

export interface LocalPackage {
  /** local id — just the name; becomes owner/name on publish */
  id: string
  name: string
  display_name: string
  description: string
  author: string
  license: string
  tags: string[]
  visibility: "public" | "private"
  environment?: PackEnvironment | null
  node_count: number
  /** set after the first publish — the registry id it pushed to */
  published_id: string | null
  latest_version: string | null
  /** true when the draft carries an uploaded icon (GET .../icon) */
  has_icon?: boolean
  created_at: string | null
  updated_at: string | null
}

export interface LocalPackageDetail extends LocalPackage {
  readme: string
  install_sh: string
  nodes: HubNodeSpec[]
  validation?: { ok: boolean; total: number; healthy: number }
}

/** One NDJSON line from POST /api/hub/local/packages/{name}/publish. */
export type HubLocalPublishEvent = {
  phase:
    | "create"
    | "manifest"
    | "readme"
    | "install"
    | "icon"
    | "node"
    | "tag"
    | "done"
    | "error"
  message?: string
  id?: string
  version?: string
  nodes?: number
  i?: number
  n?: number
  name?: string
  status?: number
  detail?: unknown
}

export type HubLocalPublishDone = HubLocalPublishEvent & {
  phase: "done"
  id: string
  version: string
  nodes: number
}

/* -- orchestrator run wire types ------------------------------------------- */

/** The run row cast/stop returns — created synchronously, status moves async. */
export interface OrchRunRow {
  id: string
  runbook_path: string
  plan_hash: string
  status: string
  trigger_kind: string
  trigger_detail: string
  created_at?: string
  started_at?: string | null
  ended_at?: string | null
  error?: Record<string, unknown> | null
}

export type OrchNodeStatus =
  | "queued" | "running" | "waiting"
  | "completed" | "failed" | "skipped" | "cancelled"

export interface OrchNodeRun {
  node_id: string
  status: OrchNodeStatus
  started_at?: string | null
  ended_at?: string | null
  log_lines?: number
  /** SUM(log_lines) over this node's scoped descendants — nonzero on
   * blueprint/loop nodes whose children wrote stdout even though the
   * card's own row wrote none (drives console auto-open) */
  child_log_lines?: number
  exit_code?: number | null
  attempt?: number
  /** JSON NodeError when status=failed — headline is the user-facing line */
  error?: { headline?: string; stderr_tail?: string; stage?: string } | null
}

/** GET /api/orch/runs/{id} — the status pill: aggregate + per-node states. */
export interface OrchRunAggregate {
  run: OrchRunRow
  state: string
  elapsed_s: number | null
  counts: Record<string, number>
  total_nodes: number
  nodes: OrchNodeRun[]
  seq: number
}

/* -- campaigns (the experiment tree, EXPERIMENT_TREE §8) ---------------- */

export interface CampaignRow {
  id: string
  name?: string | null
  runbook_path: string
  root_run_id: string
  status: "active" | "converged" | "budget_exhausted" | "stopped" | "failed"
  objective: Record<string, unknown>
  budget: Record<string, unknown>
  spent: Record<string, unknown>
  created_by?: string | null
  created_at: string
  ended_at?: string | null
  plot_spec?: PlotSpec | null
  run_count?: number
  best?: number | null
  best_metric?: string | null
}

export interface CampaignRunRow {
  campaign_id: string
  run_id: string
  parent_run_id: string | null
  depth: number
  iteration: number
  replicate: number
  from_node: string | null
  delta: Record<string, unknown> | null
  dedup_key: string | null
  decided_by: string | null
  decision: Record<string, unknown> | null
  verdict: "pending" | "kept" | "discarded" | "crashed" | "dead"
  tombstone: number
  metrics: Record<string, number>
  status: string
  trigger_detail?: string | null
}

export interface CampaignTree {
  campaign: CampaignRow
  runs: CampaignRunRow[]
  trace: { iteration: number; depth: number; run_id: string;
           parent_run_id: string | null; node_id: string; value: number }[]
  ws: string | null
  path: string | null
}

/** AI-designed plot dashboard spec — DATA BINDINGS only, never
 *  computed values. Persisted on the campaign (one bounded model
 *  call); the frontend re-binds it to live run data every render. */
export interface PlotSpecItem {
  kind: "trajectory" | "sweep"
  target?: string
  key?: string
  metric?: string
  title?: string
}

export interface PlotSpec {
  plots: PlotSpecItem[]
}

export interface TunableCandidate {
  target: string
  node: string
  port: string
  dtype: string
  required: boolean
  declared: boolean
  constraints: Record<string, unknown> | null
}

export interface OrchRunEvent {
  seq: number
  kind: string
  node_id?: string | null
  scope_path?: string
  payload?: unknown
  ts?: string
}

/** One committed output port — small artifacts parse into `value`
 *  (≤ max_inline_bytes), big ones surface as their `path`. */
export interface OrchNodeOutput {
  port: string
  dtype: string
  bytes: number
  artifact_id: string
  value?: unknown
  path?: string
  /** set for rendered artifacts (matplotlib figures → image/png) */
  mime?: string
  /** DataFrame head — rendered as a table on the card (mime x-sorcery-table) */
  preview?: { cols: string[]; rows: unknown[][]; shape: [number, number] }
}

export interface OrchNodeOutputs {
  run_id: string
  node_id: string
  outputs: OrchNodeOutput[]
}


/* -- routines (agents) ------------------------------------------------------ */

export type RoutineTriggerKind = "manual" | "schedule" | "watch" | "mention"
export type RoutineHookKind = "file_created" | "run_finished" | "chat_mention"
export type RoutineMode = "hitl" | "auto" | "full"

export type RoutineHook = {
  kind: RoutineHookKind | string
  path?: string
  condition?: Record<string, unknown>
}

export type Routine = {
  id: string
  name: string
  description: string
  instructions: string
  /** free-text tone/role injected into every run's prompt */
  personality?: string
  enabled: boolean
  mode: RoutineMode
  model: string
  trigger_kind: RoutineTriggerKind
  trigger_detail: Record<string, unknown>
  hooks: RoutineHook[]
  cooldown_s: number
  write_zone: string[]
  max_fires_per_hour: number
  context: string[]
  fail_streak: number
  next_run_at: number | null
  last_run_at: number | null
  chat_session_id: string | null
  /** every run mints its own chat instead of appending to the
   * routine's one persistent tab */
  fresh_chat?: boolean
  /** the agent avatar's seed — stored at create, stable across
   * renames; '' = fall back to the name */
  avatar_seed?: string
  /** server-shipped agent (e.g. Quill, the notebook ai_parse worker)
   * — exists for every user and can't be deleted */
  builtin?: boolean
  created_at: string
  updated_at: string
}

export type RoutineSpec = {
  name: string
  description?: string
  instructions: string
  /** free-text tone/role injected into every run's prompt */
  personality?: string
  enabled?: boolean
  mode?: RoutineMode
  model?: string
  trigger_kind?: RoutineTriggerKind
  trigger_detail?: Record<string, unknown>
  hooks?: RoutineHook[]
  cooldown_s?: number
  write_zone?: string[]
  max_fires_per_hour?: number
  context?: string[]
  /** the clarification conversation the agent was created on — seeds
   *  its chat session so runs continue the same thread */
  chat_seed?: {
    role: "user" | "assistant"
    text: string
    questions?: RoutineCompileResult["questions"]
  }[]
  /** agent-avatar seed — stored at create, stable across renames;
   *  omitted/empty = the routine name becomes the seed */
  avatar_seed?: string
  /** true = each run gets its own new chat; false/omitted = runs
   *  append to the routine's shared chat tab */
  fresh_chat?: boolean
}

export type RoutineRun = {
  id: string
  routine_id: string
  session_id: string | null
  status: string
  fired_by: string
  fire_key: string
  trigger_payload: Record<string, unknown>
  depth: number
  result: string | null
  error: string | null
  started_at: number | null
  finished_at: number | null
  created_at: number
}

export type RoutineApproval = {
  id: string
  run_id: string
  routine_id: string
  routine_name?: string
  tool: string
  params: string
  status: "pending" | "approved" | "rejected" | "expired"
  created_at: number
  resolved_at: number | null
}

export type RoutineVersion = { version: number; created_at: string }

export type RoutineCompileResult = {
  spec: {
    trigger_kind: RoutineTriggerKind
    trigger_detail: Record<string, unknown>
    hooks: RoutineHook[]
    context: string[]
    /** folders an auto-mode agent may write without asking */
    write_zone?: string[]
    mode: RoutineMode
    cooldown_s: number
    /** tone/role the model picked up from the description */
    personality?: string
    description: string
  }
  questions: {
    id: string
    question: string
    placeholder: string
    required: boolean
  }[]
  /** things the model resolved against the workspace listing —
   *  shown as proof, not asked */
  resolved: { item: string; value: string }[]
  /** the model's chat line — names what was vague and why */
  message: string
  /** full task rewritten with the user's answers (only after a reply) */
  instructions: string
}


export interface RuneConnect {
  source_port: string
  target_port: string
  port_confidence: number
}

export interface RuneSuggestion {
  type: string
  label: string
  score: number
  confidence: number
  connect?: RuneConnect
}

export interface RuneSuggestResponse {
  suggestions: RuneSuggestion[]
  personalized?: boolean
}

export interface RuneWirePair {
  source_type: string
  target_type: string
  possible: boolean
  score: number
  confidence: number
  connect?: RuneConnect | null
}

export interface RuneWiringResponse {
  task: string
  pairs: RuneWirePair[]
}

export const api = {
  /* RUNE-1 next-node suggestions — the backend proxies the recommender
   * (endpoints.rune_url) and injects the user id server-side. 503 means
   * "no copilot" — callers must treat every failure as no suggestions. */
  runeSuggest: (body: {
    source_type: string
    exclude_types?: string[]
    top_k?: number
    task?: "next" | "branch"
  }): Promise<RuneSuggestResponse> =>
    req("/api/rune/suggest", { method: "POST", body: JSON.stringify(body) }),

  /* predecessor suggestions — the upstream mirror: what should FEED this
   * node. same fire-and-forget posture as runeSuggest */
  runePrev: (body: {
    target_type: string
    exclude_types?: string[]
    top_k?: number
  }): Promise<RuneSuggestResponse> =>
    req("/api/rune/prev", { method: "POST", body: JSON.stringify(body) }),

  /* Recommendation learning events are telemetry — callers fire-and-forget
   * and catch failures locally. user_id is injected by the backend. */
  runeFeedback: (body: {
    kind: "impression" | "accept" | "reject" | "ignore" | "insert" | "delete"
    source_type?: string
    candidate_type?: string
    task?: string
    rank_shown?: number
    meta?: Record<string, unknown>
  }): Promise<{ ok?: boolean }> =>
    req("/api/rune/feedback", { method: "POST", body: JSON.stringify(body) }),

  /* Edge prediction between types of nodes already on the canvas —
   * graph completion, not next-node. Same failure posture as runeSuggest. */
  runeWiring: (body: {
    pairs: { source_type: string; target_type: string }[]
  }): Promise<RuneWiringResponse> =>
    req("/api/rune/wiring", { method: "POST", body: JSON.stringify(body) }),

  runeTransition: (body: {
    source_type: string
    target_type: string
  }): Promise<{ ok?: boolean }> =>
    req("/api/rune/transition", { method: "POST", body: JSON.stringify(body) }),

  /* Full-canvas snapshot for RUNE learning + S3 archive. user_id is
   * injected by Studio backend / overwritten by gateway. Fire-and-forget
   * — save must never fail because the recommender is down. */
  runeSnapshot: (body: {
    canvas_id: string
    title?: string | null
    graph: Record<string, unknown>
  }): Promise<{ ok?: boolean; status?: string; version?: number }> =>
    req("/api/rune/canvas/snapshot", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /* Workflow run outcome — joins against the same canvas_id used in
   * snapshots. Meta may carry per-node output summaries. */
  runeExecution: (body: {
    canvas_id?: string | null
    status: "success" | "failed" | "partial" | "cancelled"
    runtime_s?: number | null
    error?: string | null
    meta?: Record<string, unknown>
  }): Promise<{ ok?: boolean }> =>
    req("/api/rune/execution", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  storage: () => req<StorageInfo>("/api/storage"),
  setDataDir: (path: string) =>
    req<StorageInfo>("/api/storage/data-dir", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path }),
    }),
  profile: () => req<Profile>("/api/profile"),
  updateProfile: (body: { display_name?: string; avatar_seed?: string; avatar_url?: string }) =>
    req<Profile>("/api/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  uploadAvatar: (file: File) => {
    const fd = new FormData()
    fd.append("file", file)
    return req<Profile>("/api/profile/avatar", { method: "POST", body: fd })
  },
  /** Mirror an avatar change to Sorcery Labs (Firestore doc + storage
   * blob are canonical). idToken is the caller's Firebase token — the
   * backend re-verifies it against the linked uid. */
  pushAvatarLabs: (blob: Blob, idToken: string) => {
    const fd = new FormData()
    fd.append("file", blob, "avatar")
    return req<{ ok: boolean; doc_patched: boolean }>("/api/profile/avatar/labs", {
      method: "POST",
      headers: { "x-firebase-token": idToken },
      body: fd,
    })
  },
  /** Read the canonical Labs profile doc (Firestore users/{uid}) via
   * the caller's Firebase token. */
  labsProfile: (idToken: string) =>
    req<{ doc: Record<string, unknown> }>("/api/profile/labs", {
      headers: { "x-firebase-token": idToken },
    }),
  /** Write editable Labs profile fields back to Firestore users/{uid}.
   * Keys outside the editable set are dropped server-side. */
  updateLabsProfile: (fields: Record<string, string>, idToken: string) =>
    req<{ ok: boolean; patched: string[] }>("/api/profile/labs", {
      method: "PUT",
      headers: {
        "x-firebase-token": idToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ fields }),
    }),
  /** Share a workspace .runbook/.nbk/.nbook as a Labs spell — the
   * backend reads the file (workspace-confined) and calls the same
   * uploadSpellFile + publishSpell callables the labs composer does,
   * authorized by this Firebase token. Returns the public spell URL. */
  publishSpellLabs: (
    payload: {
      folder_id: string
      path: string
      /** optional .runbook canvas for a notebook share (same folder) */
      attach_path?: string | null
      /** extra .runbook canvases — every share can pin more than one */
      attach_paths?: string[]
      /** which of the canvases renders on the spell page */
      pin_path?: string | null
      title: string
      slug?: string
      tags: string[]
      visibility: "public" | "draft"
      body: string
    },
    idToken: string
  ) =>
    req<{
      ok: boolean
      id: string
      slug: string
      username: string
      visibility: string
      url: string
    }>("/api/profile/labs/spells/publish", {
      method: "POST",
      headers: {
        "x-firebase-token": idToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    }),
  /** Help-menu feedback → users/{uid}/feedback in Labs (the
   * submitFeedback callable, owner token authorized). Local-only
   * accounts have no token — callers fall back to mail. */
  submitFeedback: (
    payload: {
      kind: "question" | "feature" | "reach" | "review" | "other"
      message: string
      context?: Record<string, string>
    },
    idToken: string
  ) =>
    req<{ ok: boolean; id?: string }>("/api/profile/labs/feedback", {
      method: "POST",
      headers: {
        "x-firebase-token": idToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    }),
  /** The active admin-designed ReviewCard prompt — {id, title,
   * questions} or null when no survey is live. */
  labsReviewPrompt: (idToken: string) =>
    req<{ prompt: ReviewPrompt | null }>("/api/profile/labs/review-prompt", {
      headers: { "x-firebase-token": idToken },
    }),
  /** File the card's answers into review_responses. */
  submitReviewResponse: (
    promptId: string,
    answers: Record<string, string | number>,
    idToken: string
  ) =>
    req<{ ok: boolean; id?: string }>("/api/profile/labs/review-response", {
      method: "POST",
      headers: {
        "x-firebase-token": idToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt_id: promptId, answers }),
    }),
  /** Record a cancel / remind-me-later on the user's Firestore doc —
   *  honored by the prompt lookup on every device. */
  dismissReviewPrompt: (
    promptId: string,
    action: "snooze" | "dismiss",
    idToken: string
  ) =>
    req<{ ok: boolean }>("/api/profile/labs/review-dismiss", {
      method: "POST",
      headers: {
        "x-firebase-token": idToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt_id: promptId, action }),
    }),
  settings: (scope = "user") =>
    req<Record<string, unknown>>(`/api/settings?scope=${scope}`),
  setSetting: (key: string, value: unknown, scope = "user") =>
    req(`/api/settings/${key}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value, scope }),
    }),
  getSetting: (key: string, scope = "user") =>
    req<{ key: string; scope: string; value: unknown }>(
      `/api/settings/${key}?scope=${scope}`
    ),
  remoteStatus: () => req<RemoteStatus>("/api/remote/status"),
  setRemote: (body: {
    enabled: boolean
    relay_url?: string
    name?: string
    token?: string
  }) =>
    req<RemoteStatus>("/api/remote", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  pushRemoteToken: (token: string) =>
    req<{ ok: boolean }>("/api/remote/token", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  /** Fresh QR pairing payload — single use, expires in minutes. */
  remoteQr: () =>
    req<{ qr: string; exp: number }>("/api/remote/qr", { method: "POST" }),
  /** Kick a tunneled client off this machine — drops its session at
   *  the relay AND revokes the device's durable re-dial code, so the
   *  phone lands back on the pair screen. */
  remoteKill: (sid: string) =>
    req<{ ok: boolean } & RemoteStatus>(`/api/remote/sessions/${sid}`, {
      method: "DELETE",
    }),
  /** Sign out every remote device — kicks all live sessions and
   *  revokes every outstanding re-dial credential. */
  remoteKillAll: () =>
    req<{ ok: boolean; killed: number } & RemoteStatus>(
      "/api/remote/sessions",
      { method: "DELETE" },
    ),
  systemStats: () => req<SystemStats>("/api/system/stats"),
  health: () => req<{ ok: boolean; service: string; version: string }>("/health"),
  workspaces: () => req<WorkspaceFolder[]>("/api/workspaces"),
  addWorkspace: (path: string, name?: string) =>
    req<WorkspaceFolder>("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, name }),
    }),
  removeWorkspace: (id: string) =>
    req(`/api/workspaces/${id}`, { method: "DELETE" }),
  browseDirs: (path?: string, hidden?: boolean) =>
    req<{
      path: string
      parent: string | null
      home: string
      shortcuts?: {
        home: string
        desktop: string
        documents: string | null
        computer: string | null
      }
      dirs: { name: string; path: string }[]
      truncated: boolean
      error: string | null
    }>(
      `/api/workspaces/browse?${path ? `path=${encodeURIComponent(path)}&` : ""}${hidden ? "hidden=1" : ""}`
    ),
  ensureDefaultWorkspace: () =>
    req<WorkspaceFolder>("/api/workspaces/default", { method: "POST" }),
  pickFolder: () =>
    req<{ path: string | null }>("/api/workspaces/pick-folder", { method: "POST" }),
  openExplorer: (path?: string) =>
    req<{ ok: boolean; path: string }>(
      `/api/workspaces/open-explorer${path ? `?path=${encodeURIComponent(path)}` : ""}`,
      { method: "POST" },
    ),
  listDir: (ws: string, path = "") =>
    req<FileStat[]>(`/api/files/${ws}/list?path=${encodeURIComponent(path)}`),
  tree: (ws: string, path = "", depth = 2) =>
    req<FileStat>(
      `/api/files/${ws}/tree?path=${encodeURIComponent(path)}&depth=${depth}`
    ),
  readFile: (
    ws: string,
    path: string,
    range?: { offset?: number; limit?: number },
  ) =>
    req<FileRead>(
      `/api/files/${ws}/file?path=${encodeURIComponent(path)}` +
        (range?.offset ? `&offset=${range.offset}` : "") +
        (range?.limit ? `&limit=${range.limit}` : ""),
    ),
  statFile: (ws: string, path: string) =>
    req<FileStat>(
      `/api/files/${ws}/stat?path=${encodeURIComponent(path)}`,
    ),
  gitStatus: (ws: string) =>
    req<GitInfo>(`/api/files/${ws}/git-status`),
  searchFiles: (ws: string, q: string, limit = 50) =>
    req<{ path: string; name: string; type: string }[]>(
      `/api/files/${ws}/search?q=${encodeURIComponent(q)}&limit=${limit}`
    ),
  writeFile: (
    ws: string,
    path: string,
    content: string,
    etag?: string,
    encoding?: "utf-8" | "base64"
  ) =>
    req<FileStat>(`/api/files/${ws}/file?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, etag, encoding }),
    }),
  mkdir: (ws: string, path: string) =>
    req<FileStat>(`/api/files/${ws}/mkdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path }),
    }),
  deletePath: (ws: string, path: string, recursive = false) =>
    req(
      `/api/files/${ws}/file?path=${encodeURIComponent(path)}&recursive=${recursive}`,
      { method: "DELETE" }
    ),
  movePath: (ws: string, src: string, dst: string, overwrite = false) =>
    req<FileStat>(`/api/files/${ws}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ src, dst, overwrite }),
    }),
  copyPath: (ws: string, src: string, dst: string, overwrite = false) =>
    req<FileStat>(`/api/files/${ws}/copy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ src, dst, overwrite }),
    }),
  /** Raw-body streaming upload — the backend writes to disk in chunks so
   *  multi-GB files are fine. XHR instead of fetch: only XHR exposes
   *  request-body upload progress (xhr.upload.onprogress). */
  uploadFile: (ws: string, path: string, file: File, onProgress?: (loaded: number, total: number) => void) =>
    new Promise<FileStat>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open("PUT", `${apiBase()}/api/files/${ws}/upload?path=${encodeURIComponent(path)}`)
      const token = authToken.get()
      if (token) xhr.setRequestHeader("authorization", `Bearer ${token}`)
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded, e.total)
      }
      xhr.onload = () => {
        if (xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText))
        } else {
          let data: { detail?: unknown } = {}
          try { data = JSON.parse(xhr.responseText) } catch { data = { detail: `HTTP ${xhr.status}` } }
          reject(new ApiError(xhr.status, data))
        }
      }
      xhr.onerror = () => reject(new ApiError(0, { detail: "network error" }))
      xhr.send(file)
    }),
  /** Direct-download URL — the endpoint takes the session token as a
   *  query param because a plain anchor can't set headers. Files come
   *  back raw; directories come back as a streamed .zip. */
  downloadUrl: (ws: string, path: string) => {
    const t = authToken.get()
    return `${apiBase()}/api/files/${ws}/download?path=${encodeURIComponent(path)}&token=${encodeURIComponent(t ?? "")}`
  },

  /* -- auth ----------------------------------------------------------------- */
  me: () => req<MeInfo>("/api/auth/me"),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  /** /api/auth/mode — public capability probe. Sign-in is Firebase-only
   * product-wide; auth_mode is reported as "firebase" for older clients. */
  authMode: () =>
    req<{
      desktop: boolean
      /** product tier — teams/enterprise show the admin console;
       * absent on older backends (derive from `desktop`) */
      edition?: "desktop" | "server" | "teams" | "enterprise"
      /** standalone installs only — the login page may offer a
       * credential-free guest session (POST /api/auth/guest) */
      guest?: boolean
      signup: boolean
      auth_mode: "firebase"
      firebase: boolean
      /** Sorcery Labs origin — account creation lives there; firebase
       * sign-ins without a Labs users/{uid} doc get sent here */
      labs_url?: string
    }>("/api/auth/mode"),
  /** Sorcery account sign-in — the backend verifies the Firebase ID
   * token (public certs, no shipped secret) and mints the normal
   * session token. */
  firebaseLogin: (idToken: string) =>
    req<LoginResponse>("/api/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id_token: idToken }),
    }),
  /** Skip-login guest session — desktop edition only (404 elsewhere).
   *  With an anonymous Firebase id_token the session binds to that
   *  guest uid (own account/data); without one it falls back to the
   *  shared local guest account. */
  guestLogin: (idToken?: string) =>
    req<LoginResponse>("/api/auth/guest", {
      method: "POST",
      headers: idToken ? { "content-type": "application/json" } : undefined,
      body: idToken ? JSON.stringify({ id_token: idToken }) : undefined,
    }),
  /** QR/share-code redeem — reached THROUGH the tunnel; the code is the
   *  credential. Returns the normal login response plus `relay_code`
   *  (the durable key-bound re-dial credential the caller persists). */
  remotePair: (code: string, pubkey: string) =>
    req<LoginResponse & { relay_code?: string }>("/api/remote/pair", {
      method: "POST",
      body: JSON.stringify({ code, pubkey }),
    }),

  /* -- spells: ready-made workflow/skill catalog (labs mirror) ---------------- */
  spellSearch: (q: string, limit = 8, requireRunbook = false) =>
    req<{ matches: SpellMatch[]; unavailable?: string }>(
      `/api/spells/search?q=${encodeURIComponent(q)}&limit=${limit}` +
        (requireRunbook ? "&require_runbook=1" : "")
    ),
  spellFetch: (id: string) =>
    req<SpellFile>(`/api/spells/fetch?id=${encodeURIComponent(id)}`),
  spellBundle: (id: string) =>
    req<SpellBundle>(`/api/spells/bundle?id=${encodeURIComponent(id)}`),

  /* -- notifications ---------------------------------------------------------- */
  notifications: () =>
    req<{ items: AppNotification[]; unread: number }>("/api/notifications"),
  markNotificationRead: (id: string) =>
    req<{ notification: AppNotification }>(
      `/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }
    ),
  markAllNotificationsRead: () =>
    req<{ marked: number }>("/api/notifications/read-all", { method: "POST" }),
  deleteNotification: (id: string) =>
    req<{ deleted: string }>(
      `/api/notifications/${encodeURIComponent(id)}`, { method: "DELETE" }
    ),
  clearNotifications: () =>
    req<{ cleared: number }>("/api/notifications/clear", { method: "POST" }),

  /* -- runs — workflow execution instances ----------------------------------- */
  runs: () => req<{ runs: Run[] }>("/api/runs"),
  run: (id: string) => req<{ run: Run; events: RunEvent[] }>(`/api/runs/${id}`),
  createRun: (b: { title: string; source: string; meta?: Record<string, unknown> }) =>
    req<{ run: Run }>("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(b),
    }),
  startRun: (id: string) => req<{ run: Run }>(`/api/runs/${id}/start`, { method: "POST" }),
  finishRun: (id: string, status = "done") =>
    req<{ run: Run }>(`/api/runs/${id}/finish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    }),

  /* -- orchestrator node packs — the palette ⚙ upload flow ----------------- */
  validateNodes: (nodes: unknown[], pack = "") =>
    req<NodePackReport>("/api/orch/nodes/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pack, nodes }),
    }),
  /* the analyzer's read on a pasted source — the node editor's
   * auto-fill (function name, ports, docstring description) */
  analyzeNode: (b: {
    source_code: string
    language: string
    function_name?: string
  }) =>
    req<NodeAnalysis>("/api/orch/nodes/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(b),
    }),
  /* recompile-check the installed set — Manage tab's Recompile; the
   * backend re-runs the analyzer on each entry's stored params.code */
  revalidateNodes: () =>
    req<NodePackReport>("/api/orch/nodes/revalidate", { method: "POST" }),
  installNodes: (nodes: unknown[], pack = "") =>
    req<{ installed: number; skipped: string[]; report: NodePackReport }>(
      "/api/orch/nodes/install",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pack, nodes }),
      }
    ),
  customNodes: (q?: string) =>
    req<{ nodes: CustomNodeEntry[] }>(
      `/api/orch/nodes${q ? `?q=${encodeURIComponent(q)}` : ""}`
    ),
  deleteCustomNode: (id: string) =>
    req<{ ok: boolean }>(`/api/orch/nodes/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /* batch — one request for the Manage tab's multi-select; `missing`
   * ids weren't installed (skipped, not an error) */
  deleteCustomNodes: (ids: string[]) =>
    req<{ deleted: number; missing: string[] }>("/api/orch/nodes", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    }),

  /* -- Sorcery Hub — proxied to the standalone registry service. Public
   * reads ride anonymous at the hub; mutations use the caller's stored
   * hub token (SecretService) — the frontend never holds one. ---------- */
  hubStatus: () => req<HubStatus>("/api/hub/status"),
  hubLogin: (username: string, password: string) =>
    req<{ signed_in: boolean; username: string }>("/api/hub/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    }),
  hubRegister: (username: string, password: string) =>
    req<unknown>("/api/hub/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    }),
  hubLogout: () =>
    req<{ signed_in: boolean }>("/api/hub/auth/logout", { method: "POST" }),
  /** Sorcery sign-in: exchange the Firebase ID token for a hub token
   *  pair — one identity across Labs/Studio/hub, no hub password. The
   *  backend forwards it to the registry, which verifies it and reads
   *  the Labs users/{uid} doc (the account authority). */
  hubFirebase: (idToken: string) =>
    req<{ signed_in: boolean; username: string }>("/api/hub/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id_token: idToken }),
    }),
  hubMe: () => req<HubMe>("/api/hub/auth/me"),
  hubPackages: (opts: {
    q?: string; tag?: string; owner?: string; limit?: number; offset?: number
  } = {}) => {
    const p = new URLSearchParams()
    if (opts.q) p.set("q", opts.q)
    if (opts.tag) p.set("tag", opts.tag)
    if (opts.owner) p.set("owner", opts.owner)
    if (opts.limit) p.set("limit", String(opts.limit))
    if (opts.offset) p.set("offset", String(opts.offset))
    const qs = p.toString()
    return req<{ packages: HubPackage[] }>(
      `/api/hub/packages${qs ? `?${qs}` : ""}`)
  },
  hubPackage: (id: string) =>
    req<HubPackageDetail>(`/api/hub/packages/${id}`),
  hubPackageSub: <T = unknown>(id: string, sub: string, params?: Record<string, string>) => {
    const qs = params ? `?${new URLSearchParams(params)}` : ""
    return req<T>(`/api/hub/packages/${id}/${sub}${qs}`)
  },
  /** Package icon — binary endpoint, fetched as a blob because <img> can't
   *  attach the Bearer token. Returns an object URL (caller revokes) or
   *  null when the pack has no icon. */
  hubPackageIcon: async (id: string): Promise<string | null> => {
    const token = authToken.get()
    const res = await fetch(`${apiBase()}/api/hub/packages/${id}/icon`, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    })
    if (!res.ok) return null
    return URL.createObjectURL(await res.blob())
  },
  hubInstall: (id: string, version?: string, nodesOnly?: boolean) =>
    req<HubInstallResult>(`/api/hub/packages/${id}/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: version ?? null,
        nodes_only: !!nodesOnly,
      }),
    }),
  hubUninstall: (id: string) =>
    req<{ pack: string; removed: number }>(
      `/api/hub/packages/${id}/uninstall`, { method: "POST" }),
  hubInstalled: () =>
    req<{ packs: HubInstalledPack[] }>("/api/hub/installed"),
  /** authed write passthrough — create/edit/publish; the hub enforces
   *  owner namespaces, this just forwards the verb+path+body */
  hubRepo: <T = unknown>(
    id: string,
    method: "POST" | "DELETE" | "PATCH",
    body?: unknown,
  ) =>
    req<T>(`/api/hub/repos/${id}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  hubRepoSub: <T = unknown>(
    id: string,
    sub: string,
    method: "POST" | "PUT" | "DELETE" | "PATCH",
    body?: unknown,
    params?: Record<string, string>,
  ) => {
    const qs = params ? `?${new URLSearchParams(params)}` : ""
    return req<T>(`/api/hub/repos/${id}/${sub}${qs}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  },

  /* -- local draft packages — create/edit/install with NO hub sign-in;
   * only hubLocalPublish reaches the registry (401 → sign-in dialog) -- */
  hubLocalPackages: () =>
    req<{ packages: LocalPackage[] }>("/api/hub/local/packages"),
  hubLocalCreate: (b: {
    name: string; display_name?: string; description?: string
    license?: string; tags?: string[]; visibility?: string
    environment?: PackEnvironment
  }) =>
    req<LocalPackage>("/api/hub/local/packages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(b),
    }),
  hubLocalPackage: (name: string) =>
    req<{ package: LocalPackageDetail }>(
      `/api/hub/local/packages/${encodeURIComponent(name)}`),
  hubLocalPatch: (name: string, patch: Partial<{
    display_name: string; description: string; author: string
    license: string; tags: string[]; visibility: string
    environment: PackEnvironment | null
  }>) =>
    req<LocalPackage>(`/api/hub/local/packages/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  hubLocalDelete: (name: string) =>
    req<{ deleted: boolean }>(
      `/api/hub/local/packages/${encodeURIComponent(name)}`,
      { method: "DELETE" }),
  hubLocalText: (name: string, sub: "readme" | "install-sh", content: string) =>
    req(`/api/hub/local/packages/${encodeURIComponent(name)}/${sub}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content }),
    }),
  /** Draft icon — binary endpoint, same blob dance as hubPackageIcon. */
  hubLocalIcon: async (name: string): Promise<string | null> => {
    const token = authToken.get()
    const res = await fetch(
      `${apiBase()}/api/hub/local/packages/${encodeURIComponent(name)}/icon`,
      { headers: token ? { authorization: `Bearer ${token}` } : undefined },
    )
    if (!res.ok) return null
    return URL.createObjectURL(await res.blob())
  },
  hubLocalSetIcon: (name: string, content_b64: string, mime: string) =>
    req(`/api/hub/local/packages/${encodeURIComponent(name)}/icon`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content_b64, mime }),
    }),
  hubLocalSaveNode: (name: string, spec: unknown) =>
    req(`/api/hub/local/packages/${encodeURIComponent(name)}/nodes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec),
    }),
  hubLocalDeleteNode: (name: string, fn: string) =>
    req(`/api/hub/local/packages/${encodeURIComponent(name)}/nodes/${encodeURIComponent(fn)}`,
      { method: "DELETE" }),
  hubLocalInstall: (name: string) =>
    req<HubInstallResult>(
      `/api/hub/local/packages/${encodeURIComponent(name)}/install`,
      { method: "POST" }),
  hubLocalUninstall: (name: string) =>
    req<{ pack: string; removed: number }>(
      `/api/hub/local/packages/${encodeURIComponent(name)}/uninstall`,
      { method: "POST" }),
  /** Streams NDJSON progress from local→hub publish. `onProgress` fires
   *  per phase (create/node/tag/…); resolves with the final `done` event.
   *  Closing the UI must NOT abort this — the publishes store owns it. */
  hubLocalPublish: async (
    name: string,
    version: string,
    changelog: string,
    onProgress?: (ev: HubLocalPublishEvent) => void,
  ): Promise<HubLocalPublishDone> => {
    const path = `/api/hub/local/packages/${encodeURIComponent(name)}/publish`
    const token = authToken.get()
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify({ version, changelog }),
    }
    const res = tunActive()
      ? await tunFetch(path, init, headers)
      : await fetch(apiBase() + path, init)
    if (!res.ok) {
      if (res.status === 401 && !path.startsWith("/api/auth/")) {
        authToken.clear()
        window.dispatchEvent(new Event("sorcery:unauth"))
      }
      let data: { detail?: unknown } = {}
      try {
        data = await res.json()
      } catch {
        data = { detail: `HTTP ${res.status}` }
      }
      throw new ApiError(res.status, data as { detail?: string })
    }
    if (!res.body) {
      throw new ApiError(502, { detail: "publish stream empty" })
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ""
    let done: HubLocalPublishDone | null = null
    for (;;) {
      const { value, done: eof } = await reader.read()
      if (eof) break
      buf += dec.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let ev: HubLocalPublishEvent
        try {
          ev = JSON.parse(line) as HubLocalPublishEvent
        } catch {
          continue
        }
        onProgress?.(ev)
        if (ev.phase === "done") {
          done = ev as HubLocalPublishDone
        } else if (ev.phase === "error") {
          const detail =
            typeof ev.detail === "string"
              ? ev.detail
              : ev.detail && typeof ev.detail === "object"
                && "message" in ev.detail
                ? String((ev.detail as { message: unknown }).message)
                : "Publish failed"
          throw new ApiError(
            typeof ev.status === "number" ? ev.status : 502,
            { detail },
          )
        }
      }
    }
    if (!done) {
      throw new ApiError(502, { detail: "publish ended without a result" })
    }
    return done
  },
  castRunbook: (ws: string, path: string, doc: unknown) =>
    req<OrchRunRow>("/api/orch/cast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ws, path, doc }),
    }),
  castRunbookNode: (ws: string, path: string, node_id: string, doc: unknown) =>
    req<OrchRunRow>("/api/orch/cast_node", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ws, path, node_id, doc }),
    }),
  castRunbookFrom: (ws: string, path: string, node_id: string,
                    opts?: { doc?: unknown; pins?: Record<string, unknown>; resume_from?: string | string[] }) =>
    req<OrchRunRow>("/api/orch/cast_from", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ws, path, node_id,
        doc: opts?.doc, pins: opts?.pins, resume_from: opts?.resume_from,
      }),
    }),
  /** Optimize tab's tunable-target picker — unwired input ports of the
   * compiled plan (blueprint internals included as 'bp_1/inner.port'). */
  tunableCandidates: (ws: string, path: string, doc: unknown) =>
    req<{ candidates: TunableCandidate[]; errors?: { message: string }[] }>(
      "/api/orch/tunable-candidates", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ws, path, doc }),
      }),
  /** Experiments — campaign list for the rail panel. */
  orchCampaigns: () =>
    req<{ campaigns: CampaignRow[] }>("/api/orch/campaigns"),
  /** Campaign tree payload — runs + metrics + trace; the graph tab. */
  orchCampaign: (id: string) =>
    req<CampaignTree>(`/api/orch/campaigns/${encodeURIComponent(id)}`),
  /** The campaign's persisted plot spec — null → auto-derive. */
  orchCampaignPlots: (id: string) =>
    req<{ spec: PlotSpec | null }>(
      `/api/orch/campaigns/${encodeURIComponent(id)}/plots`),
  /** One bounded model call → AI-designed plot spec, persisted on the
   *  campaign. Subsequent renders bind it to live data — the AI is
   *  consulted once, not per render. */
  orchSuggestCampaignPlots: (id: string) =>
    req<{ spec: PlotSpec }>(
      `/api/orch/campaigns/${encodeURIComponent(id)}/plots`,
      { method: "POST" }),
  /** 'Promote leaf' — bake winner overrides into the runbook as
   *  params; one explicit user-confirmed write. */
  promoteCampaignLeaf: (ws: string, path: string, overrides: Record<string, unknown>) =>
    req<{ ok: boolean; applied: number }>("/api/orch/campaigns/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ws, path, overrides }),
    }),
  orchRun: (id: string) => req<OrchRunAggregate>(`/api/orch/runs/${id}`),
  /** GET /api/orch/inspect — the Blueprint node's interface probe:
   * unwired required inputs (the slots a loop/input_map binds) + every
   * declared out-port, plus a content hash for staleness. */
  orchInspect: (ws: string, path: string) =>
    req<{
      inputs: {
        slot: string; node: string; title: string;
        port: string; dtype: string; required: boolean
      }[]
      outs: { node: string; title: string; port: string; dtype: string }[]
      hash: string
      path: string
      /** compile problems the probe tolerated — the interface was
       *  still derived from declared ports; empty = clean body */
      errors?: string[]
    }>(
      `/api/orch/inspect?ws=${encodeURIComponent(ws)}&path=${encodeURIComponent(path)}`
    ),
  /** POST /api/orch/runs/{id}/gates/{node} — approve/reject a waiting
   * gate; the comment lands on the `feedback` socket. */
  resolveGate: (runId: string, nodeId: string, decision: "approved" | "rejected", comment = "") =>
    req<{ status: string }>(
      `/api/orch/runs/${runId}/gates/${encodeURIComponent(nodeId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, comment }),
      }
    ),
  /** GET /api/orch/runs/{id}/scopes — paginated scoped node_runs, the
   * loop inspector's per-item view. */
  orchRunScopes: (id: string, opts?: { node?: string; status?: string; offset?: number; limit?: number }) => {
    const q = new URLSearchParams()
    if (opts?.node) q.set("node", opts.node)
    if (opts?.status) q.set("status", opts.status)
    if (opts?.offset) q.set("offset", String(opts.offset))
    if (opts?.limit) q.set("limit", String(opts.limit))
    const s = q.toString()
    return req<{
      total: number; offset: number; limit: number
      rows: {
        node_id: string; scope_path: string; status: string;
        attempt: number; error: unknown
      }[]
    }>(`/api/orch/runs/${id}/scopes${s ? `?${s}` : ""}`)
  },
  orchRunsFor: (ws: string, path: string, limit = 20) =>
    req<{ runs: OrchRunRow[] }>(
      `/api/orch/runs?ws=${encodeURIComponent(ws)}&path=${encodeURIComponent(path)}&limit=${limit}`
    ),
  orchRunEvents: (id: string, afterSeq = 0, limit = 5000) =>
    req<{ events: OrchRunEvent[] }>(
      `/api/orch/runs/${id}/events?after_seq=${afterSeq}&limit=${limit}`
    ),
  orchNodeLogs: (
    id: string,
    nodeId: string,
    opts?: { tail?: boolean; offset?: number; limit?: number }
  ) => {
    const q = new URLSearchParams()
    if (opts?.tail) q.set("tail", "true")
    if (opts?.offset) q.set("offset", String(opts.offset))
    if (opts?.limit) q.set("limit", String(opts.limit))
    const s = q.toString()
    return req<{ lines: string[]; next_offset: number; eof: boolean }>(
      `/api/orch/runs/${id}/nodes/${encodeURIComponent(nodeId)}/logs${s ? `?${s}` : ""}`
    )
  },
  orchNodeOutputs: (id: string, nodeId: string) =>
    req<OrchNodeOutputs>(`/api/orch/runs/${id}/nodes/${encodeURIComponent(nodeId)}/outputs`),
  stopOrchRun: (id: string) =>
    req<OrchRunRow>(`/api/orch/runs/${id}/stop`, { method: "POST" }),
  deleteOrchRun: (id: string) =>
    req<{ ok: boolean; id: string }>(`/api/orch/runs/${id}`, {
      method: "DELETE",
    }),
  /** Reset at the source — every run the runbook has produced, not just
   * the one the tab shows. A partial wipe leaves older runs for a
   * reopened console to re-adopt. */
  deleteOrchRunsFor: (ws: string, path: string) =>
    req<{ ok: boolean; deleted: number }>(
      `/api/orch/runs?ws=${encodeURIComponent(ws)}&path=${encodeURIComponent(path)}`,
      { method: "DELETE" }
    ),

  /* -- secrets -------------------------------------------------------------- */
  secrets: () => req<{ secrets: SecretMeta[] }>("/api/secrets"),
  putSecret: (body: {
    key_ref: string
    value: string
    scope: "deployment" | "org" | "team" | "user"
    scope_id?: string
  }) =>
    req("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteSecret: (keyRef: string) =>
    req(`/api/secrets/${encodeURIComponent(keyRef)}`, { method: "DELETE" }),

  /* -- policy --------------------------------------------------------------- */
  policyRules: () => req<{ rules: PolicyRule[] }>("/api/policy/rules"),
  createRule: (body: {
    layer: "product" | "deployment" | "org"
    subject: string
    action: string
    resource?: string
    effect: "allow" | "deny" | "ask"
    org_id?: string
    condition?: Record<string, unknown>
  }) =>
    req<{ rule: PolicyRule }>("/api/policy/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteRule: (id: number) =>
    req(`/api/policy/rules/${id}`, { method: "DELETE" }),

  /* -- audit ---------------------------------------------------------------- */
  audit: (params?: { actor?: string; category?: string; result?: string; limit?: number }) => {
    const q = new URLSearchParams()
    if (params?.actor) q.set("actor", params.actor)
    if (params?.category) q.set("category", params.category)
    if (params?.result) q.set("result", params.result)
    if (params?.limit) q.set("limit", String(params.limit))
    const s = q.toString()
    return req<{ events: AuditEvent[] }>(`/api/audit${s ? `?${s}` : ""}`)
  },
  auditVerify: () =>
    req<{ ok: boolean; events: number; broken_at?: number }>("/api/audit/verify"),

  /* -- agent / chat ------------------------------------------------------------ */
  agentFlags: () => req<AgentFlags>("/api/agent/flags"),
  agentPatchFlags: (patch: Partial<AgentFlags>) =>
    req<AgentFlags>("/api/agent/flags", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  agentModels: () =>
    req<{
      models: (string | AgentModelInfo)[]
      /** paid-tier catalog — locked upsell rows on free plans; entries
       *  already usable never repeat here (server dedupes) */
      hosted?: (string | AgentModelInfo)[]
    }>("/api/agent/models"),
  /* Settings → Integrations — connectable external services (ollama,
   * vllm). PUT hot-swaps the provider on the live registry, so a
   * connect lands in the model picker without a restart. */
  integrations: () =>
    req<{ integrations: IntegrationStatus[] }>("/api/integrations"),
  updateIntegration: (
    id: string,
    patch: { url?: string | null; enabled?: boolean }
  ) =>
    req<IntegrationStatus>(
      `/api/integrations/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(patch) }
    ),
  /** GET /api/agent/knowledge-graph — the agent's accumulated entity
   *  graph (db=graph): nodes + edges + per-type counts. */
  agentKnowledgeGraph: (limit = 500, graphId = "main") =>
    req<KnowledgeGraphPayload>(
      `/api/agent/knowledge-graph?limit=${limit}&graph_id=${encodeURIComponent(graphId)}`
    ),
  /** GET /api/agent/knowledge-graphs — id/title/counts of every graph
   *  the agent has built (the Knowledge tab's list). */
  agentKnowledgeGraphs: () =>
    req<{ graphs: KnowledgeGraphSummary[] }>("/api/agent/knowledge-graphs"),
  /** PATCH /api/agent/knowledge-graphs/{id} — rename (card label only). */
  agentRenameKnowledgeGraph: (id: string, title: string) =>
    req<{ id: string; title: string }>(
      `/api/agent/knowledge-graphs/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      }
    ),
  /** DELETE /api/agent/knowledge-graphs/{id} — drop one graph (main is
   *  emptied; profile removes the user's rules/habits). */
  agentDeleteKnowledgeGraph: (id: string) =>
    req<{ deleted: string; nodes: number; edges: number }>(
      `/api/agent/knowledge-graphs/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    ),
  /** POST /api/agent/knowledge-graphs/{id}/duplicate — clone a graph
   *  card into a new named graph (Knowledge tab's Duplicate). */
  agentDuplicateKnowledgeGraph: (id: string) =>
    req<{ id: string; title: string; nodes: number; edges: number }>(
      `/api/agent/knowledge-graphs/${encodeURIComponent(id)}/duplicate`,
      { method: "POST" }
    ),
  /** POST /api/agent/profile/{id}/{action} — edit a profile rule/habit
   *  from the Knowledge tab: disable|enable|dismiss|delete|promote. */
  agentProfileAction: (id: string, action: string) =>
    req<Record<string, unknown>>(
      `/api/agent/profile/${encodeURIComponent(id)}/${action}`,
      { method: "POST" }
    ),
  agentSessions: () => req<{ sessions: AgentSession[] }>("/api/agent/sessions"),
  agentCreateSession: (body: { title?: string; model?: string }) =>
    req<AgentSession>("/api/agent/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  agentSession: (id: string) =>
    req<{ session: AgentSession; messages: AgentMessage[] }>(
      `/api/agent/sessions/${encodeURIComponent(id)}`
    ),
  agentPatchSession: (
    id: string,
    patch: { title?: string; model?: string; archived?: boolean; title_auto?: boolean }
  ) =>
    req<AgentSession>(`/api/agent/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  /* fork clones the conversation server-side and broadcasts
     agent.session so every window grows the tab; `until` branches —
     clones only up to that message id */
  agentForkSession: (id: string, until?: number) =>
    req<AgentSession>(
      `/api/agent/sessions/${encodeURIComponent(id)}/fork` +
        (until != null ? `?until=${until}` : ""),
      { method: "POST" }
    ),
  agentDeleteSession: (id: string) =>
    req<{ ok: boolean }>(`/api/agent/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /* send commits the user row and ENQUEUES the turn — the assistant's
   *  rows arrive over ws (agent.delta → agent.message), not in the
   *  response body */
  agentSend: (id: string, content: string, meta?: MessageMeta) =>
    req<{
      session_id: string
      user: AgentMessage
      accepted: true
      /* the session's turn was already running — this message is a
       *  queued steer, not the input driving the current turn */
      queued?: boolean
    }>(
      `/api/agent/sessions/${encodeURIComponent(id)}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, meta }),
      }
    ),
  /* cancels the session's running turn — the loop's cancel path
   *  persists a 'Stopped' row and still broadcasts turn_end */
  agentStop: (id: string) =>
    req<{ ok: boolean; stopped: boolean }>(
      `/api/agent/sessions/${encodeURIComponent(id)}/stop`,
      { method: "POST" }
    ),
  /* chat attachments — same raw-body XHR shape as uploadFile; the
     backend streams to the user's agent dir and runs the format's
     extractor server-side. The response is ndjson: {"stage":"extract",
     "pct":N} progress lines (reported via onStage) then one final
     {"attachment": {...}} line. */
  agentUpload: (
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    onStage?: (stage: string, pct: number) => void
  ) =>
    new Promise<AgentAttachment>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open("POST", `${apiBase()}/api/agent/uploads?name=${encodeURIComponent(file.name)}`)
      const token = authToken.get()
      if (token) xhr.setRequestHeader("authorization", `Bearer ${token}`)
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded, e.total)
      }
      // responseText grows as ndjson lines stream in — parse complete
      // lines only; the last line carries the finished attachment
      let consumed = 0
      let attachment: AgentAttachment | null = null
      const drain = () => {
        const text = xhr.responseText
        for (;;) {
          const nl = text.indexOf("\n", consumed)
          if (nl === -1) break
          const line = text.slice(consumed, nl).trim()
          consumed = nl + 1
          if (!line) continue
          try {
            const msg = JSON.parse(line)
            if (msg.stage) onStage?.(msg.stage, msg.pct ?? 0)
            if (msg.attachment) attachment = msg.attachment
          } catch { /* tolerate a torn line — next drain retries */ }
        }
      }
      xhr.onprogress = drain
      xhr.onload = () => {
        if (xhr.status < 300) {
          drain()
          if (attachment) resolve(attachment)
          else reject(new ApiError(0, { detail: "malformed upload response" }))
        } else {
          let data: { detail?: unknown } = {}
          try { data = JSON.parse(xhr.responseText) } catch { data = { detail: `HTTP ${xhr.status}` } }
          reject(new ApiError(xhr.status, data))
        }
      }
      xhr.onerror = () => reject(new ApiError(0, { detail: "network error" }))
      xhr.send(file)
    }),
  /** URL for an uploaded attachment's raw bytes — <img> can't set
   *  auth headers, so the token rides the query (same pattern as
   *  file downloads) */
  agentUploadUrl: (path: string) => {
    const t = authToken.get()
    return `${apiBase()}/api/agent/uploads/raw?path=${encodeURIComponent(path)}&token=${encodeURIComponent(t ?? "")}`
  },
  agentAsks: () =>
    req<{ asks: (AgentAsk & { id: string })[] }>("/api/agent/asks"),
  /* sessions with a live turn — seeds the history spinner after a
   *  refresh, when no ws events have replayed yet */
  agentRunning: () =>
    req<{ running: string[] }>("/api/agent/running"),
  /* the @-picker's backend-owned categories — tools/skills/dbs are
     flag-filtered server-side so a disabled source can't be picked */
  agentMentions: () => req<MentionSources>("/api/agent/mentions"),
  agentAnswerAsk: (requestId: string, body: AskAnswer) =>
    req<{ ok: boolean }>(
      `/api/agent/asks/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    ),
  /** the UI's reply to a studio_command — the suspended tool call
   *  resolves with this StudioResult verbatim */
  agentStudioResult: (requestId: string, result: unknown) =>
    req<{ ok: boolean }>(
      `/api/agent/studio-result/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ result }),
      }
    ),

  /* file reviews — agent writes snapshot the file first; the pending
     set changes over ws (agent.review) and resolves via accept
     (keep) / reject (restore the snapshot) */
  agentReviews: (sid: string) =>
    req<{ pending: ReviewItem[] }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews`
    ),
  /* 404 {detail} when the id is unknown — the review already resolved */
  agentReviewDiff: (sid: string, rid: string) =>
    req<ReviewDiff>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews/${encodeURIComponent(rid)}/diff`
    ),
  agentReviewAccept: (sid: string, rid: string) =>
    req<{ ok: boolean }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews/${encodeURIComponent(rid)}/accept`,
      { method: "POST" }
    ),
  /* 409 when the snapshot can't be restored (file changed since) */
  agentReviewReject: (sid: string, rid: string) =>
    req<{ ok: boolean; restored: boolean }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews/${encodeURIComponent(rid)}/reject`,
      { method: "POST" }
    ),
  agentReviewAcceptAll: (sid: string) =>
    req<{ accepted: number }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews/accept-all`,
      { method: "POST" }
    ),
  /* rejected counts the restores that succeeded; failed lists ids
     whose snapshots could not be restored */
  agentReviewRejectAll: (sid: string) =>
    req<{ rejected: number; failed: string[] }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/reviews/reject-all`,
      { method: "POST" }
    ),
  /* user messages sent mid-turn that the model has not yet consumed —
     they steer at the next step boundary; DELETE returns 409 when the
     model already saw the row */
  agentQueue: (sid: string) =>
    req<{ queued: AgentMessage[] }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/queue`
    ),
  agentQueueCancel: (sid: string, msgId: number) =>
    req<{ ok: boolean }>(
      `/api/agent/sessions/${encodeURIComponent(sid)}/queue/${msgId}`,
      { method: "DELETE" }
    ),

  /* package manager — envs are host resources; jobs are owner-scoped */
  pkgManagers: () => req<{ managers: PkgManager[] }>("/api/packages/managers"),
  pkgEnvs: () => req<{ envs: PkgEnv[] }>("/api/packages/envs"),
  pkgInstalled: (envId: string) =>
    req<{ packages: PkgItem[] }>(
      `/api/packages/envs/${encodeURIComponent(envId)}/installed`
    ),
  pkgSearch: (envId: string, q: string) =>
    req<{ packages: PkgItem[] }>(
      `/api/packages/envs/${encodeURIComponent(envId)}/search?q=${encodeURIComponent(q)}`
    ),
  pkgCreateEnv: (manager: string, name: string, python_version?: string) =>
    req<{ job: PkgJob }>("/api/packages/envs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manager, name, python_version }),
    }),
  pkgRemoveEnv: (envId: string) =>
    req<{ job: PkgJob }>(`/api/packages/envs/${encodeURIComponent(envId)}`, {
      method: "DELETE",
    }),
  pkgJob: (envId: string, action: string, packages: string[], channel?: string) =>
    req<{ job: PkgJob }>(
      `/api/packages/envs/${encodeURIComponent(envId)}/jobs`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, packages, channel }),
      }
    ),
  pkgJobs: () => req<{ jobs: PkgJob[] }>("/api/packages/jobs"),
  pkgJobDetail: (id: string) =>
    req<{ job: PkgJob }>(`/api/packages/jobs/${id}`),
  pkgCancelJob: (id: string) =>
    req<{ ok: boolean }>(`/api/packages/jobs/${id}`, { method: "DELETE" }),

  /* routines — user-declared agents fired by schedule/watch/mention.
   * Every spec field the server validates comes back in `routine`;
   * trigger_detail is structured ({kind:"interval"|"daily"|"weekly"|
   * "once", …}) — the server echoes the resolved next_run_at. */
  routines: () => req<{ routines: Routine[] }>("/api/agent/routines"),
  /** one-shot LLM compile: free text -> spec proposal + questions;
   *  the proposal is never persisted — create re-validates */
  compileRoutine: (body: {
    instructions: string
    model?: string
    tz?: string
    /** the spec decided so far — the model edits it, not redoes it */
    current?: Record<string, unknown>
    /** the clarification chat after the description */
    transcript?: {
      role: "assistant" | "user"
      text: string
      questions?: RoutineCompileResult["questions"]
    }[]
  }) =>
    req<RoutineCompileResult>("/api/agent/routines/compile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  createRoutine: (spec: RoutineSpec) =>
    req<{ routine: Routine }>("/api/agent/routines", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec),
    }),
  routine: (id: string) =>
    req<{ routine: Routine; pending_approvals: RoutineApproval[] }>(
      `/api/agent/routines/${encodeURIComponent(id)}`
    ),
  patchRoutine: (id: string, patch: Partial<RoutineSpec>) =>
    req<{ routine: Routine }>(`/api/agent/routines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  deleteRoutine: (id: string) =>
    req<{ deleted: string }>(`/api/agent/routines/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runRoutine: (id: string) =>
    req<{ run: RoutineRun }>(
      `/api/agent/routines/${encodeURIComponent(id)}/run`,
      { method: "POST" }
    ),
  cancelRoutine: (id: string) =>
    req<{ cancelled: string[] }>(
      `/api/agent/routines/${encodeURIComponent(id)}/cancel`,
      { method: "POST" }
    ),
  routineRuns: (id: string, limit = 50) =>
    req<{ runs: RoutineRun[] }>(
      `/api/agent/routines/${encodeURIComponent(id)}/runs?limit=${limit}`
    ),
  routineVersions: (id: string) =>
    req<{ versions: RoutineVersion[] }>(
      `/api/agent/routines/${encodeURIComponent(id)}/versions`
    ),
  restoreRoutine: (id: string, version: number) =>
    req<{ routine: Routine }>(
      `/api/agent/routines/${encodeURIComponent(id)}/restore/${version}`,
      { method: "POST" }
    ),
  routineApprovals: () =>
    req<{ approvals: RoutineApproval[] }>("/api/agent/approvals"),
  resolveRoutineApproval: (id: string, approved: boolean) =>
    req<{ approval: RoutineApproval }>(
      `/api/agent/approvals/${encodeURIComponent(id)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approved }),
      }
    ),
}

import { ctx, isDebug } from "./context.js";
import type { ApiFolderType, Folder, FolderItem } from "./foldersCore.js";
import type { IndexRow, IndexSummary } from "./indexesCore.js";
import { BUSY_MESSAGE, httpErrorMessage, isFirewallPage, parseErrorBody, platformText } from "./platformError.js";

import { redactBody, redactPath, scrub, scrubAll } from "./redact.js";

export interface EliteaUser {
  id: number;
  name: string;
  email: string;
  personal_project_id: number;
}

export interface EliteaProject {
  id: number;
  name: string;
}

export interface EliteaModel {
  name: string;
  display_name: string;
  project_id: number;
  shared: boolean;
  context_window: number;
  max_output_tokens: number;
  supports_reasoning: boolean;
  supports_vision: boolean;
}

export interface ModelCatalog {
  items: EliteaModel[];
  default_model_name?: string | null;
  low_tier_default_model_name?: string | null;
  high_tier_default_model_name?: string | null;
}

/** Which applications to list: classic agents, pipelines, or both. */
export type ApplicationType = "agent" | "pipeline" | "all";

/** An EliteA agent ("application" in the API); list rows carry no versions. */
export interface EliteaAgent {
  id: number;
  name: string;
  description?: string | null;
  status?: string;
  agent_type?: string;
  tags?: Array<{ name: string }>;
}

export interface AgentVersionSummary {
  id: number;
  name: string;
  status?: string;
  created_at?: string;
  author_name?: string | null;
  author_email?: string | null;
}

export interface EliteaAgentDetails extends EliteaAgent {
  versions: AgentVersionSummary[];
  /** The default version. */
  version_details?: { id: number; name: string; agent_type?: string };
}

export interface AgentVariable {
  name: string;
  value?: unknown;
}

/** GET version/...; kept as the server sends it, the typed fields are the ones the CLI reads. */
export interface AgentVersion {
  id: number;
  name: string;
  status?: string;
  agent_type?: string;
  instructions?: string | null;
  llm_settings?: { model_name?: string | null } | null;
  tools?: Array<{ id?: number; name?: string; type?: string; toolkit_name?: string; settings?: unknown }> | null;
  /** sha256 of `instructions`, for read-before-write checks. */
  instructions_sha256?: string;
  variables?: AgentVariable[] | null;
  conversation_starters?: unknown[] | null;
  welcome_message?: string | null;
  tags?: Array<{ name: string }> | null;
  [key: string]: unknown;
}

/** POST applications: the application, its versions and the created base version in full. */
export interface CreatedApplication extends EliteaAgentDetails {
  version_details: AgentVersion;
}

export interface PipelineIssue {
  code: string;
  node_id?: string | null;
  field?: string | null;
  message: string;
  severity: "error" | "warning";
}

export interface PipelineValidation {
  valid: boolean;
  errors: PipelineIssue[];
  warnings: PipelineIssue[];
}

export interface EliteaTag {
  id: number;
  name: string;
}

/** One row of `GET skills` (no versions; tags and authors are those of all its versions). */
export interface EliteaSkill {
  id: number;
  name: string;
  description?: string | null;
  created_at?: string;
  tags?: Array<{ id?: number; name: string }>;
  authors?: Array<{ id: number; email?: string; name?: string | null }>;
  has_published_version?: boolean;
  [key: string]: unknown;
}

/** A skill version in full (`version_details`, and the answer of a version create/update). */
export interface SkillVersion {
  id: number;
  name: string;
  instructions: string;
  status?: string | null;
  author_id?: number;
  author?: { id: number; email?: string; name?: string | null } | null;
  tags?: Array<{ id?: number; name: string }>;
  created_at?: string;
  meta?: Record<string, unknown> | null;
  run_settings?: { llm_settings?: { model_name?: string | null; [key: string]: unknown } | null; ignore_project_context?: boolean } | null;
  [key: string]: unknown;
}

/** `GET skill/…/<id>[/<version>]`: the skill, its versions and one version in full. */
export interface EliteaSkillDetails {
  id: number;
  name: string;
  description: string;
  versions: AgentVersionSummary[];
  version_details?: SkillVersion | null;
  default_version_id?: number | null;
  meta?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** One file of a skill version (`skill_files`); SKILL.md is the instructions and never one. */
export interface SkillFile {
  path: string;
  size: number;
  sha256: string;
  content_type?: string;
  is_text?: boolean;
}

/** A skill attached to an agent version (`application_skills`). */
export interface AttachedSkill {
  name: string;
  skill_id?: number;
  version_id?: number;
  version_name?: string;
  [key: string]: unknown;
}

/** `skills_limits`: admin-configurable caps. */
export interface SkillLimits {
  max_skills_per_agent?: number;
  max_file_bytes?: number;
  max_package_bytes?: number;
  max_package_files?: number;
}

/** `POST skill_predict` (sync): the run's result and which version and model ran. */
export interface SkillRunResponse {
  result?: { output_text?: string; chat_history?: Array<{ role?: string; type?: string; content?: unknown }>; error?: unknown; [key: string]: unknown };
  error?: string;
  run_id?: string;
  stream_id?: string;
  skill_id?: number;
  skill_version_id?: number;
  version_name?: string;
  model?: { model_name?: string | null; model_project_id?: number | null };
  model_fallback?: boolean;
  [key: string]: unknown;
}

export interface ConversationParticipant {
  id: number;
  /** user, application (agents and pipelines), dummy (the platform's own replies), toolkit, llm, skill… */
  entity_name: string;
  entity_meta?: { id?: number; project_id?: number };
  /** Display data the platform keeps on the participant: `name`, or `user_name` for a user. */
  meta?: { name?: string; user_name?: string; [key: string]: unknown };
  /** For an agent: the version the chat runs (`version_id`), its variables… */
  entity_settings?: { version_id?: number; agent_type?: string; [key: string]: unknown };
}

export interface AgentConversation {
  id: number;
  uuid: string;
  name: string;
  participants: ConversationParticipant[];
  is_private?: boolean;
  author_id?: number;
  created_at?: string;
  updated_at?: string | null;
}

/** One row of the chat list (`conversations/prompt_lib`): no participants, only their counts. */
export interface ConversationRow {
  id: number;
  uuid: string;
  name: string;
  is_private: boolean;
  author_id: number;
  created_at: string;
  updated_at?: string | null;
  participants_count?: number;
  users_count?: number;
  message_groups_count?: number;
  /** A reply in it is still being written (EL-7385). */
  has_running_task?: boolean;
  [key: string]: unknown;
}

export interface MessageGroup {
  id: number;
  uuid: string;
  author_participant_id: number;
  is_streaming: boolean;
  /** Naive UTC, e.g. `2026-11-13T09:33:06.737438`. */
  created_at?: string;
  /** Set once the run of a reply was dispatched. */
  task_id?: string | null;
  message_items: Array<{ item_type: string; item_details?: { content?: string } }>;
  /** is_error/error: the run failed; hitl_interrupt(s)/authorization_requests: paused for the user. */
  meta?: {
    is_error?: boolean;
    error?: string | null;
    hitl_interrupt?: unknown;
    hitl_interrupts?: unknown[];
    authorization_requests?: unknown[];
    [key: string]: unknown;
  };
}

/** One entry of the configuration type catalog (`configurations/available`). */
export interface CredentialType {
  type: string;
  section: string;
  /** JSON schema of the create body; `properties.data` is the type's own schema. */
  config_schema: { title?: string; properties?: { data?: JsonSchema; [key: string]: unknown }; [key: string]: unknown };
  has_test_connection?: boolean;
  managed_by?: string | null;
  manage_url?: string | null;
  check_connection_label?: string | null;
  [key: string]: unknown;
}

export interface JsonSchema {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  writeOnly?: boolean;
  hidden?: boolean;
  enum?: unknown[];
  default?: unknown;
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  $ref?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  $defs?: Record<string, JsonSchema>;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A saved credential ("configuration" in the API), as list and details return it. */
export interface Credential {
  id: number;
  uuid: string;
  project_id: number;
  elitea_title: string;
  label?: string | null;
  type: string;
  section: string;
  data: Record<string, unknown>;
  meta?: Record<string, unknown>;
  shared?: boolean;
  status_ok?: boolean;
  status_logs?: string | null;
  author_id?: number | null;
  created_at?: string;
  updated_at?: string | null;
  [key: string]: unknown;
}

/** Sections whose rows are credentials (integrations and AI provider keys). */
export const CREDENTIAL_SECTIONS = ["credentials", "ai_credentials"];

/**
 * One toolkit type of the catalog (`toolkits/prompt_lib`): the JSON schema of a toolkit's
 * `settings`, keyed by type in the catalog. Credential fields carry `configuration_types`.
 */
export interface ToolkitType extends JsonSchema {
  metadata?: { label?: string; hidden?: boolean; categories?: string[]; [key: string]: unknown };
}

/** A saved toolkit ("tool" in the API), as list and details return it. */
export interface Toolkit {
  id: number;
  type: string;
  name?: string | null;
  description?: string | null;
  toolkit_name?: string | null;
  author_id?: number;
  settings: Record<string, unknown>;
  meta?: Record<string, unknown>;
  created_at?: string;
  [key: string]: unknown;
}

/** GET toolkit_available_tools: the tools a toolkit discovers at run time (MCP, OpenAPI…). */
export interface DiscoveredTools {
  tools?: Array<{ name: string; description?: string | null }>;
  args_schemas?: Record<string, unknown>;
}

/** POST test_toolkit_tool with await_response: the tool's own answer, kept as the SDK gives it. */
export interface ToolTestResult {
  success?: boolean;
  result?: unknown;
  error?: string | null;
  execution_time_seconds?: number;
  requires_authorization?: boolean;
  [key: string]: unknown;
}

/** POST check_connection: what the platform answered, kept as it said it. */
export interface ConnectionCheck {
  ok: boolean;
  message?: string;
  /** The type needs a browser sign-in before it can connect. */
  signInRequired?: boolean;
}

/** The PAT is missing, expired, revoked, or lacks access. */
export class AuthError extends Error {
  constructor(message = "EliteA rejected the token — run `elitea-cli login` again") {
    super(message);
    this.name = "AuthError";
  }
}

export class EliteaError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 when the server could not be reached. */
    readonly status: number,
    /** The platform's error code (`TOKEN_SCOPE_PROJECT`, `project_budget_exceeded`, …). */
    readonly code?: string,
    /** What the platform said, unformatted: its text and its field errors. */
    readonly platform?: PlatformSaid,
  ) {
    super(message);
    this.name = "EliteaError";
  }
}

/** What the platform said, unformatted: its text, its field errors and the field it names. */
export interface PlatformSaid {
  text?: string;
  fields: string[];
  field?: string;
}

/** HTTP 403: the token works but lacks access to this project or item. */
export class AccessDeniedError extends EliteaError {
  constructor(message = "Forbidden", code?: string, platform?: PlatformSaid) {
    super(message, 403, code, platform);
    this.name = "AccessDeniedError";
  }
}

/**
 * A 403 from the network proxy of Codex's sandbox (#8023): EliteA never got the request, so it says
 * nothing about the token or the role. Like a command the gate refuses, it needs an approved run.
 */
export class SandboxBlockedError extends AccessDeniedError {
  constructor(reason?: string) {
    super(
      `Codex's sandbox blocked this request${reason ? `: ${reason}` : ""}\n` +
        `EliteA did not receive it; the token and your role are not the cause. ` +
        `Run the same command again with sandbox_permissions="require_escalated" and a justification that names it.`,
    );
    this.name = "SandboxBlockedError";
  }
}

/**
 * A 403 from Cloudflare's firewall in front of EliteA (#8028): EliteA never got the request. Not an
 * AccessDeniedError, whose handlers add advice about the role. Exit 4, from the status.
 */
export class FirewallBlockedError extends EliteaError {
  constructor(ray?: string | null) {
    super(
      `Cloudflare's firewall blocked this request (HTTP 403${ray ? `, Ray ID ${ray}` : ""}); EliteA did not receive it. ` +
        `The token and your role are not the cause${ray ? "; give the Ray ID to EliteA support" : ""}`,
      403,
    );
    this.name = "FirewallBlockedError";
  }
}

/** A write EliteA didn't answer in time (#8032). Whether it was applied is not known here. Exit 8. */
export class NoAnswerError extends EliteaError {
  constructor(readonly timeoutMs: number) {
    const seconds = Math.round(timeoutMs / 1000);
    const waited = seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`;
    super(`EliteA did not answer in ${waited}`, 0);
    this.name = "NoAnswerError";
  }
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RequestOptions {
  /** JSON body. */
  body?: unknown;
  /** Aborts the request (a client-side timeout, Ctrl-C). */
  signal?: AbortSignal;
  /** Node's fetch dispatcher for this request (see `longWaitDispatcher`). */
  dispatcher?: unknown;
  /** multipart/form-data body (file uploads); fetch sets the boundary. */
  form?: FormData;
  /** A body sent unchanged (the `api` command's -f); set Content-Type in `headers`. */
  raw?: string;
  /** Added to the path's query string. */
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  /** The response body is a file: --debug logs only its status and length, never reads it. */
  binary?: boolean;
}

export interface ListAgentsOptions {
  /** Name search on the server. */
  query?: string;
  pageSize?: number;
  /** "agent" (default): classic agents; "pipeline": pipelines; "all": both. */
  type?: ApplicationType;
  /** Every tag must match (the server ANDs them). */
  tagIds?: number[];
  /** Any version with one of these statuses. */
  statuses?: string[];
  /** Any version by this author. */
  authorId?: number;
  /** Stop after this many rows. */
  maxTotal?: number;
  /** Only these ids (a folder's items, #7997): read in chunks of 100; [] lists nothing. */
  ids?: number[];
}

/**
 * Rows of `ids` only, one request per chunk of 100 ids (the list routes' `ids` filter takes at
 * most 100), in the order of the chunks; `max` cuts the result.
 */
async function byIdChunks<T>(ids: number[], max: number | undefined, read: (chunk: number[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    rows.push(...(await read(ids.slice(i, i + 100))));
    if (max !== undefined && rows.length >= max) break;
  }
  return max === undefined ? rows : rows.slice(0, max);
}

/**
 * A fetch dispatcher without Node's 5-minute headers/body timeouts, for a sync call that EliteA
 * answers only when the run ends (`skill_predict`): the CLI's own --timeout decides instead.
 * Built from the class of Node's global undici dispatcher (no extra dependency); that exists once
 * any fetch ran, which every command does before a run. undefined → the default timeouts apply.
 */
export function longWaitDispatcher(): unknown {
  const global = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")];
  const Agent = (global as { constructor?: unknown } | undefined)?.constructor;
  if (typeof Agent !== "function") return undefined;
  try {
    return new (Agent as new (opts: object) => unknown)({ headersTimeout: 0, bodyTimeout: 0 });
  } catch {
    return undefined;
  }
}

/** The longest an import or a fork may take: big bundles need minutes, a lost request never ends (#8032). */
export const IMPORT_TIMEOUT_MS = 10 * 60_000;
/** Toolkits are copied in about a second each. */
export const TOOLKIT_FORK_TIMEOUT_MS = 60_000;

/** Public project that holds the shared models; not a useful default for users. */
export const PUBLIC_PROJECT_ID = 1;

export class EliteaClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get llmBaseUrl(): string {
    return `${this.baseUrl}/llm`;
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /**
   * One HTTP exchange with the token, nothing mapped (the `api` command uses it as is).
   * Redirects are never followed; an unreachable server is an EliteaError with status 0.
   */
  async send(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = withQuery(path, opts.query);
    const jsonBody = opts.body !== undefined && opts.form === undefined && opts.raw === undefined;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
      ...opts.headers,
      Authorization: `Bearer ${this.token}`,
    };
    const body = opts.form ?? opts.raw ?? (jsonBody ? JSON.stringify(opts.body) : undefined);
    const started = Date.now();
    let res: Response;
    try {
      // An invalid token gets a 302 to the login page, not a 401.
      const extra = { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : {}) };
      res = await this.fetchImpl(`${this.baseUrl}${url}`, { method, headers, body, redirect: "manual", ...extra } as RequestInit);
    } catch (err) {
      if (opts.signal?.aborted) {
        if (isDebug()) console.error(`${method} ${redactPath(url, ctx.secretKeys)} → no answer, stopped waiting (${Date.now() - started} ms)`);
        throw err;
      }
      const reason = ((err as Error).cause as Error | undefined)?.message ?? (err as Error).message;
      if (isDebug()) console.error(`${method} ${redactPath(url, ctx.secretKeys)} → network error (${Date.now() - started} ms)`);
      throw new EliteaError(`Cannot reach ${this.baseUrl}: ${reason}`, 0);
    }
    if (isDebug() && opts.binary && res.ok) {
      console.error(`${method} ${redactPath(url, ctx.secretKeys)} → ${res.status} (${Date.now() - started} ms)`);
      console.error(`  response: (file, ${res.headers.get("content-length") ?? "unknown"} bytes)`);
      return res;
    }
    if (isDebug()) return this.logExchange(method, url, typeof body === "string" ? body : opts.form ? "(multipart form)" : "", res, started);
    return res;
  }

  /**
   * --debug: `METHOD path?query → status (ms)`, then the masked bodies; never the token (AC-13).
   * The body is read once and handed back in a new Response: reading a clone and then the
   * original fails on large bodies ("Body has already been read", the toolkit type catalog).
   */
  private async logExchange(method: string, url: string, body: string, res: Response, started: number): Promise<Response> {
    const extra = ctx.secretKeys;
    // Values the user typed for this command never appear, whatever key carries them (AC-14).
    const clean = (text: string) => scrubAll(text, ctx.secretValues);
    console.error(`${method} ${redactPath(url, extra)} → ${res.status} (${Date.now() - started} ms)`);
    if (body) console.error(`  request:  ${body.startsWith("(") ? body : clean(redactBody(body, extra))}`);
    const raw = await res.text().catch(() => "");
    const text = scrub(raw, this.token);
    if (text) console.error(`  response: ${clean(redactBody(text, extra))}`);
    const empty = [101, 204, 205, 304].includes(res.status);
    return new Response(empty ? null : raw, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  /** A call with EliteA's errors mapped to CLI errors (AC-8…AC-12). JSON in, JSON out; 204 → undefined. */
  async request<T>(method: HttpMethod, path: string, options: RequestOptions = {}, retried = false): Promise<T> {
    const res = await this.send(method, path, options);
    if (res.ok) {
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }
    // Only reads are retried: a write may have been applied before the 503 (AC-12).
    if (res.status === 503 && method === "GET" && !retried) {
      // Busy worker pool: {"error": "temporarily_unavailable", "retry_after": 5}
      const err = parseErrorBody(await res.text().catch(() => ""), res.headers.get("retry-after"));
      await new Promise((resolve) => setTimeout(resolve, Math.min(err.retryAfter ?? 5, 30) * 1000));
      return this.request<T>(method, path, options, true);
    }
    return this.fail(method, path, res);
  }

  /**
   * A response that is not 2xx as the CLI error for it (AC-8…AC-12). Public for callers that read
   * the error body themselves first (the Schedules refusals carry data) and hand the rest back here.
   */
  async fail(method: HttpMethod, path: string, res: Response): Promise<never> {
    const bare = path.split("?")[0]!;
    if (res.status === 401) throw new AuthError();
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") ?? "";
      if (isLoginRedirect(location)) throw new AuthError();
      throw new EliteaError(`EliteA ${bare} redirected unexpectedly to ${location || "(no location)"}`, res.status);
    }
    const raw = await res.text().catch(() => "");
    const err = parseErrorBody(raw, res.headers.get("retry-after"));
    // Codex's proxy names its rule here (`blocked-by-method-policy`, `blocked-by-mitm-hook`, …).
    if (res.status === 403 && res.headers.get("x-proxy-error")?.startsWith("blocked-by-")) throw new SandboxBlockedError(err.text);
    if (res.status === 403 && isFirewallPage(raw, res.headers)) throw new FirewallBlockedError(res.headers.get("cf-ray"));
    if (res.status === 503 && method !== "GET") throw new EliteaError(BUSY_MESSAGE, 503, err.code);
    const message = httpErrorMessage(res.status, bare, err, { projectId: ctx.projectId, operation: ctx.operation });
    const said = { text: platformText(err), fields: err.fields, field: err.field };
    if (res.status === 403) throw new AccessDeniedError(message, err.code, said);
    throw new EliteaError(message, res.status, err.code, said);
  }

  getUser(): Promise<EliteaUser> {
    return this.get<EliteaUser>("/api/v2/auth/user/");
  }

  /** Projects the user is a member of. The trailing id is just a routing context. */
  async listProjects(contextProjectId: number): Promise<EliteaProject[]> {
    const rows = await this.get<Array<EliteaProject & { suspended?: boolean }>>(
      `/api/v2/projects/project/default/${contextProjectId}?check_public_role=true`,
    );
    return rows.filter((p) => !p.suspended).map(({ id, name }) => ({ id, name }));
  }

  getModels(projectId: number): Promise<ModelCatalog> {
    return this.get<ModelCatalog>(`/api/v2/configurations/models/${projectId}?include_shared=true`);
  }

  /**
   * Agents in the project, newest first; `query` filters by name on the server. Pipelines are
   * applications too and share this endpoint: `type` "agent" (the default) leaves them out,
   * "pipeline" returns only them, "all" both.
   */
  async listAgents(projectId: number, opts: ListAgentsOptions = {}): Promise<EliteaAgent[]> {
    if (opts.ids) {
      return byIdChunks(opts.ids, opts.maxTotal, async (chunk) => {
        const params = this.agentParams({ ...opts, ids: undefined }, chunk.length, 0);
        params.set("ids", chunk.join(","));
        const page = await this.get<{ rows: EliteaAgent[] }>(`/api/v2/elitea_core/applications/prompt_lib/${projectId}?${params}`);
        return page.rows;
      });
    }
    const pageSize = opts.pageSize ?? 100;
    const type = opts.type ?? "agent";
    const max = opts.maxTotal ?? Infinity;
    const agents: EliteaAgent[] = [];
    for (;;) {
      const limit = Math.min(pageSize, max - agents.length);
      if (limit <= 0) return agents;
      const params = this.agentParams({ ...opts, type }, limit, agents.length);
      const page = await this.get<{ total: number; rows: EliteaAgent[] }>(
        `/api/v2/elitea_core/applications/prompt_lib/${projectId}?${params}`,
      );
      agents.push(...page.rows);
      if (page.rows.length === 0 || agents.length >= page.total) return agents;
    }
  }

  private agentParams(opts: ListAgentsOptions, limit: number, offset: number): URLSearchParams {
    const type = opts.type ?? "agent";
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (opts.query) params.set("query", opts.query);
    if (type !== "all") params.set("agents_type", type === "agent" ? "classic" : "pipeline");
    if (opts.tagIds?.length) params.set("tags", opts.tagIds.join(","));
    if (opts.statuses?.length) params.set("statuses", opts.statuses.join(","));
    if (opts.authorId !== undefined) params.set("author_id", String(opts.authorId));
    return params;
  }

  /** Agent with its versions; `version_details` is the default version. */
  getAgent(projectId: number, agentId: number): Promise<EliteaAgentDetails> {
    return this.get<EliteaAgentDetails>(`/api/v2/elitea_core/application/prompt_lib/${projectId}/${agentId}`);
  }

  /** Full configuration of one version (instructions, model, tools, variables…). */
  getVersion(projectId: number, agentId: number, versionId: number): Promise<AgentVersion> {
    return this.get<AgentVersion>(`/api/v2/elitea_core/version/prompt_lib/${projectId}/${agentId}/${versionId}`);
  }

  /** New agent or pipeline with its `base` version (exactly one version, named base). */
  createApplication(projectId: number, body: Record<string, unknown>): Promise<CreatedApplication> {
    return this.request<CreatedApplication>("POST", `/api/v2/elitea_core/applications/prompt_lib/${projectId}`, { body });
  }

  /** Change one version; fields left out of `body` keep their value. `name` is required. 201 → the version. */
  updateVersion(projectId: number, agentId: number, versionId: number, body: Record<string, unknown>): Promise<AgentVersion> {
    return this.request<AgentVersion>("PUT", `/api/v2/elitea_core/version/prompt_lib/${projectId}/${agentId}/${versionId}`, { body });
  }

  /** New version from a full version body; `copy_skills_from_version_id` copies that version's skills. */
  createVersion(projectId: number, agentId: number, body: Record<string, unknown>): Promise<AgentVersion> {
    return this.request<AgentVersion>("POST", `/api/v2/elitea_core/versions/prompt_lib/${projectId}/${agentId}`, { body });
  }

  setDefaultVersion(projectId: number, agentId: number, versionId: number): Promise<EliteaAgentDetails> {
    return this.request<EliteaAgentDetails>("PATCH", `/api/v2/elitea_core/default_version/prompt_lib/${projectId}/${agentId}`, {
      body: { version_id: versionId },
    });
  }

  /** The agent or pipeline with all its versions (204). */
  async deleteApplication(projectId: number, agentId: number): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/application/prompt_lib/${projectId}/${agentId}`);
  }

  /** One version; a version other agents use needs `replacementVersionId` to move them first. */
  async deleteVersion(projectId: number, agentId: number, versionId: number, replacementVersionId?: number): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/version/prompt_lib/${projectId}/${agentId}/${versionId}`, {
      query: { replacement_version_id: replacementVersionId },
    });
  }

  /** Check pipeline YAML without saving; HTTP 200 whether it is valid or not. */
  validatePipeline(projectId: number, yaml: string): Promise<PipelineValidation> {
    return this.request<PipelineValidation>("POST", `/api/v2/elitea_core/validate_pipeline/prompt_lib/${projectId}`, {
      body: { pipeline_yaml: yaml },
    });
  }

  /** Credential types this project can create, with their schemas (admin-managed types are left out). */
  async listCredentialTypes(projectId: number): Promise<CredentialType[]> {
    const params = new URLSearchParams(CREDENTIAL_SECTIONS.map((s) => ["section", s]));
    return this.get<CredentialType[]>(`/api/v2/configurations/available/${projectId}?${params}`);
  }

  /**
   * Credentials of the project, then (`includeShared`) those the public project shares. Every page
   * is read; `type` filters on the server.
   */
  async listCredentials(projectId: number, opts: { type?: string; includeShared?: boolean; ids?: number[] } = {}): Promise<Credential[]> {
    if (opts.ids) {
      // A folder holds this project's credentials only: the shared list is not read.
      return byIdChunks(opts.ids, undefined, async (chunk) => {
        const params = new URLSearchParams(CREDENTIAL_SECTIONS.map((s) => ["section", s]));
        if (opts.type) params.append("type", opts.type);
        params.set("offset", "0");
        params.set("limit", String(chunk.length));
        params.set("ids", chunk.join(","));
        const page = await this.get<{ items?: Credential[] }>(`/api/v2/configurations/configurations/${projectId}?${params}`);
        const wanted = new Set(chunk);
        return (page.items ?? []).filter((c) => wanted.has(c.id));
      });
    }
    type Page = { total?: number; items?: Credential[]; shared?: { total?: number; items?: Credential[] } };
    const PAGE = 100;
    const page = (own: number, shared?: number) => {
      const params = new URLSearchParams(CREDENTIAL_SECTIONS.map((s) => ["section", s]));
      if (opts.type) params.append("type", opts.type);
      params.set("offset", String(own));
      params.set("limit", String(shared === undefined ? PAGE : 1));
      if (shared !== undefined) {
        params.set("include_shared", "true");
        params.set("shared_offset", String(shared));
        params.set("shared_limit", String(PAGE));
      }
      return this.get<Page>(`/api/v2/configurations/configurations/${projectId}?${params}`);
    };
    // The server wraps an offset past the end back to 0, so the loops stop on the total.
    const own: Credential[] = [];
    for (;;) {
      const p = await page(own.length);
      own.push(...(p.items ?? []));
      if (!p.items?.length || own.length >= (p.total ?? 0)) break;
    }
    const shared: Credential[] = [];
    while (opts.includeShared) {
      const p = (await page(0, shared.length)).shared;
      shared.push(...(p?.items ?? []));
      if (!p?.items?.length || shared.length >= (p.total ?? 0)) break;
    }
    return [...own, ...shared];
  }

  /** One credential with its stored data; secret fields hold `{{secret.…}}` references, not values. */
  getCredential(projectId: number, credentialId: number): Promise<Credential> {
    return this.get<Credential>(`/api/v2/configurations/configuration/${projectId}/${credentialId}`);
  }

  createCredential(projectId: number, body: Record<string, unknown>): Promise<Credential> {
    return this.request<Credential>("POST", `/api/v2/configurations/configurations/${projectId}`, { body });
  }

  /** `data` replaces the stored data wholesale; other fields left out keep their value. */
  updateCredential(projectId: number, credentialId: number, body: Record<string, unknown>): Promise<Credential> {
    return this.request<Credential>("PUT", `/api/v2/configurations/configuration/${projectId}/${credentialId}`, { body });
  }

  async deleteCredential(projectId: number, credentialId: number): Promise<void> {
    await this.request("DELETE", `/api/v2/configurations/configuration/${projectId}/${credentialId}`);
  }

  /**
   * Run the type's connection check on a saved credential: its stored data (vault references are
   * resolved on the server) and its uuid, which credential governance tests instead of the body.
   * A failed check (400) or a needed sign-in (401 requires_authorization) is a result, not an error.
   */
  async checkCredential(projectId: number, credential: Credential): Promise<ConnectionCheck> {
    const path = `/api/v2/configurations/check_connection/${projectId}/${encodeURIComponent(credential.type)}`;
    const opts = { body: credential.data, query: { configuration_uuid: credential.uuid } };
    const res = await this.send("POST", path, opts);
    const body = res.ok || res.status === 400 || res.status === 401 ? await res.clone().json().catch(() => undefined) : undefined;
    const said = (body ?? {}) as { success?: boolean; message?: unknown; error?: unknown; requires_authorization?: boolean };
    const message = typeof said.message === "string" ? said.message : typeof said.error === "string" ? said.error : undefined;
    if (res.ok) return { ok: said.success !== false, message };
    if (res.status === 401 && said.requires_authorization) return { ok: false, message, signInRequired: true };
    if (res.status === 400 && said.success === false) return { ok: false, message };
    return this.fail("POST", path, res);
  }

  /** Toolkit types this project can use, keyed by type; blocked types are left out by the platform. */
  listToolkitTypes(projectId: number, opts: { mcp?: boolean } = {}): Promise<Record<string, ToolkitType>> {
    return this.request<Record<string, ToolkitType>>("GET", `/api/v2/elitea_core/toolkits/prompt_lib/${projectId}`, {
      query: { mcp: opts.mcp ? "true" : undefined },
    });
  }

  /**
   * Toolkits of the project (agents linked as tools are not toolkits and are left out), newest
   * first. Every page is read; `types` and `mcp` filter on the server.
   */
  async listToolkits(projectId: number, opts: { query?: string; types?: string[]; mcp?: boolean; ids?: number[] } = {}): Promise<Toolkit[]> {
    const PAGE = 100;
    const params = (limit: number, offset: number) => {
      const p = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (opts.query) p.set("query", opts.query);
      for (const t of opts.types ?? []) p.append("toolkit_type", t);
      if (opts.mcp) p.set("mcp", "true");
      return p;
    };
    if (opts.ids) {
      return byIdChunks(opts.ids, undefined, async (chunk) => {
        const p = params(chunk.length, 0);
        p.set("ids", chunk.join(","));
        return (await this.get<{ rows: Toolkit[] }>(`/api/v2/elitea_core/tools/prompt_lib/${projectId}?${p}`)).rows;
      });
    }
    const rows: Toolkit[] = [];
    for (;;) {
      const page = await this.get<{ total: number; rows: Toolkit[] }>(`/api/v2/elitea_core/tools/prompt_lib/${projectId}?${params(PAGE, rows.length)}`);
      rows.push(...page.rows);
      if (page.rows.length === 0 || rows.length >= page.total) return rows;
    }
  }

  /** One toolkit with its stored settings: credentials as references, secrets as `{{secret.…}}`. */
  getToolkit(projectId: number, toolkitId: number): Promise<Toolkit> {
    return this.get<Toolkit>(`/api/v2/elitea_core/tool/prompt_lib/${projectId}/${toolkitId}`);
  }

  /** 201 → the toolkit. Secret settings are moved to the vault by the platform. */
  createToolkit(projectId: number, body: Record<string, unknown>): Promise<Toolkit> {
    return this.request<Toolkit>("POST", `/api/v2/elitea_core/tools/prompt_lib/${projectId}`, { body });
  }

  /** Replaces the toolkit: `type`, `name`, `author_id`, `settings` and `meta` are all sent. */
  updateToolkit(projectId: number, toolkitId: number, body: Record<string, unknown>): Promise<Toolkit> {
    return this.request<Toolkit>("PUT", `/api/v2/elitea_core/tool/prompt_lib/${projectId}/${toolkitId}`, { body });
  }

  /** 204. Links to agent versions are removed with it (the database cascades); nothing is refused. */
  async deleteToolkit(projectId: number, toolkitId: number): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/tool/prompt_lib/${projectId}/${toolkitId}`);
  }

  /** Tools discovered at run time (MCP servers, OpenAPI specs); `{tools: []}` for fixed toolkits. */
  discoverToolkitTools(projectId: number, toolkitId: number): Promise<DiscoveredTools> {
    return this.get<DiscoveredTools>(`/api/v2/elitea_core/toolkit_available_tools/prompt_lib/${projectId}/${toolkitId}`);
  }

  /**
   * Link a toolkit to an agent version (`attach`) or unlink it. `selectedTools` is the version's
   * own choice of the toolkit's tools; undefined = all of them. 400 `{error}` for a published
   * version, a link that already exists or is already gone.
   */
  async setToolkitRelation(
    projectId: number,
    toolkitId: number,
    rel: { agentId: number; versionId: number; attach: boolean; selectedTools?: string[] },
  ): Promise<void> {
    await this.request("PATCH", `/api/v2/elitea_core/tool/prompt_lib/${projectId}/${toolkitId}`, {
      body: {
        entity_id: rel.agentId,
        entity_version_id: rel.versionId,
        entity_type: "agent",
        has_relation: rel.attach,
        ...(rel.selectedTools === undefined ? {} : { selected_tools: rel.selectedTools }),
      },
    });
  }

  /**
   * Link an agent or pipeline version (the child) as a sub-agent of an agent version (the parent),
   * or unlink it. Not `setToolkitRelation`: only this endpoint refuses a cycle, a self-link and
   * nesting deeper than the platform allows (application_tools.application_toolkit_change_relation).
   * Linking another version of a child already linked repoints that link (`updated_version`).
   * 400 `{error}` for a published/embedded parent, "Already exists relation…", a cycle, the depth.
   */
  setSubagentRelation(
    projectId: number,
    child: { agentId: number; versionId: number },
    parent: { agentId: number; versionId: number },
    attach: boolean,
  ): Promise<{ has_relation?: boolean; tool_id?: number; updated_version?: boolean; already_removed?: boolean }> {
    return this.request("PATCH", `/api/v2/elitea_core/application_relation/prompt_lib/${projectId}/${child.agentId}/${child.versionId}`, {
      body: { entity_id: parent.agentId, entity_version_id: parent.versionId, has_relation: attach },
    });
  }

  /**
   * Run one tool of a saved toolkit and wait for its answer (the platform's REST twin of the
   * `test_toolkit_tool` socket event). `{result}` when it finished; a timeout is a 400 "Timeout".
   */
  testToolkitTool(
    projectId: number,
    toolkit: Pick<Toolkit, "id" | "type" | "toolkit_name" | "settings">,
    tool: string,
    params: Record<string, unknown>,
    timeoutSeconds: number,
  ): Promise<{ result?: ToolTestResult; task_id?: string }> {
    return this.request("POST", `/api/v2/elitea_core/test_toolkit_tool/prompt_lib/${projectId}`, {
      query: { await_response: "true", timeout: timeoutSeconds },
      body: toolRunBody(toolkit, tool, params),
    });
  }

  /**
   * Start one tool of a saved toolkit and return at once (`await_response=false`) with its task id.
   * `index_data` always goes this way: the sync mode stops the task at its timeout (#7979). For
   * `index_data` the platform runs the toolkit as stored, writes the index row (`in_progress`, this
   * task id, the parameters as the saved settings) and refuses a run already going with 400.
   */
  startToolkitTool(
    projectId: number,
    toolkit: Pick<Toolkit, "id" | "type" | "toolkit_name" | "settings">,
    tool: string,
    params: Record<string, unknown>,
  ): Promise<{ task_id?: string }> {
    return this.request("POST", `/api/v2/elitea_core/test_toolkit_tool/prompt_lib/${projectId}`, {
      query: { await_response: "false" },
      body: toolRunBody(toolkit, tool, params),
    });
  }

  /** A task's status (`pending`, `running`, `stopped`…); a task the node no longer knows → 400 "Unknown task". */
  getTask(projectId: number, taskId: string): Promise<{ status?: string }> {
    return this.get(`/api/v2/elitea_core/application_task/prompt_lib/${projectId}/${encodeURIComponent(taskId)}`);
  }

  /** The indexes of a toolkit, newest first; `[]` before anything was indexed. 400 when the toolkit cannot index. */
  listIndexes(projectId: number, toolkitId: number): Promise<IndexRow[]> {
    return this.get<IndexRow[]>(`/api/v2/elitea_core/index_meta/prompt_lib/${projectId}/${toolkitId}`);
  }

  /** The short list: name, state, updated_on, scheduled, schedulable. */
  indexSummary(projectId: number, toolkitId: number): Promise<IndexSummary[]> {
    return this.request("GET", `/api/v2/elitea_core/index_meta/prompt_lib/${projectId}/${toolkitId}`, { query: { summary: "true" } });
  }

  /** Save the settings the next run and the next scheduled run use; 404 unknown index, 409 while it runs. */
  saveIndexSettings(projectId: number, toolkitId: number, index: string, configuration: Record<string, unknown>): Promise<{ ok?: boolean; configuration?: Record<string, unknown> }> {
    return this.request("PUT", `/api/v2/elitea_core/index_config/prompt_lib/${projectId}/${toolkitId}/${encodeURIComponent(index)}`, { body: { configuration } });
  }

  /** Stop a run: its new chunks are removed, earlier data stays. `null` task id when the row has none. */
  stopIndex(projectId: number, toolkitId: number, index: string, taskId: string | null): Promise<{ ok?: boolean; cancelled?: boolean; reason?: string }> {
    return this.request("DELETE", `/api/v2/elitea_core/index_cancel/prompt_lib/${projectId}/${toolkitId}/${encodeURIComponent(index)}/${encodeURIComponent(taskId ?? "null")}`);
  }

  /** Delete an index by its row id: its runs, every chunk and its schedule. */
  async deleteIndex(projectId: number, toolkitId: number, rowId: string): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/index_meta/prompt_lib/${projectId}/${toolkitId}/${encodeURIComponent(rowId)}`);
  }

  /** Skills attached to a version (they are not part of the version object). */
  async getVersionSkills(projectId: number, versionId: number): Promise<AttachedSkill[]> {
    return (await this.getAgentVersionSkills(projectId, versionId)).skills ?? [];
  }

  /** The skills attached to an agent version and the per-agent cap (`max_skills`). */
  getAgentVersionSkills(projectId: number, versionId: number): Promise<{ skills?: AttachedSkill[]; max_skills?: number }> {
    return this.get(`/api/v2/elitea_core/application_skills/prompt_lib/${projectId}/${versionId}`);
  }

  /** The platform's skill caps (platform-wide today; the path is per project). */
  getSkillLimits(projectId: number): Promise<SkillLimits> {
    return this.get<SkillLimits>(`/api/v2/elitea_core/skills_limits/prompt_lib/${projectId}`);
  }

  /** Attach a skill version to an agent version (201) or detach the skill (200). */
  async setSkillRelation(projectId: number, skillId: number, rel: { agentVersionId: number; attach: boolean; skillVersionId?: number }): Promise<void> {
    await this.request("PATCH", `/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}`, {
      body: {
        entity_version_id: rel.agentVersionId,
        entity_type: "agent",
        has_relation: rel.attach,
        ...(rel.attach ? { skill_version_id: rel.skillVersionId } : {}),
      },
    });
  }

  /** The files of one version (SKILL.md is the instructions, never listed). */
  async listSkillFiles(projectId: number, skillId: number, versionId: number): Promise<SkillFile[]> {
    const res = await this.get<{ files?: SkillFile[] }>(`/api/v2/elitea_core/skill_files/prompt_lib/${projectId}/${skillId}/${versionId}`);
    return res.files ?? [];
  }

  private skillFilePath(projectId: number, skillId: number, versionId: number, path: string): string {
    return `/api/v2/elitea_core/skill_file/prompt_lib/${projectId}/${skillId}/${versionId}/${path.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** One file's bytes. */
  async readSkillFile(projectId: number, skillId: number, versionId: number, path: string): Promise<Buffer> {
    const url = this.skillFilePath(projectId, skillId, versionId, path);
    const res = await this.send("GET", url, { binary: true, dispatcher: longWaitDispatcher() });
    if (!res.ok) return this.fail("GET", url, res);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Create or replace one file of a draft version (multipart, so any bytes). 200 → its entry. */
  writeSkillFile(projectId: number, skillId: number, versionId: number, path: string, data: Uint8Array): Promise<SkillFile> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)]), path.split("/").pop() ?? path);
    return this.request<SkillFile>("PUT", this.skillFilePath(projectId, skillId, versionId, path), { form, dispatcher: longWaitDispatcher() });
  }

  async deleteSkillFile(projectId: number, skillId: number, versionId: number, path: string): Promise<void> {
    await this.request("DELETE", this.skillFilePath(projectId, skillId, versionId, path));
  }

  /**
   * The version as the platform exports it: `.md` without files, a ZIP of `<name>/SKILL.md` and the
   * files with them; `filename` from Content-Disposition.
   */
  async exportSkill(projectId: number, skillId: number, versionId?: number): Promise<{ data: Buffer; filename?: string; contentType?: string }> {
    const url = `/api/v2/elitea_core/skill_export/prompt_lib/${projectId}/${skillId}${versionId === undefined ? "" : `/${versionId}`}`;
    const res = await this.send("GET", url, { binary: true, dispatcher: longWaitDispatcher() });
    if (!res.ok) return this.fail("GET", url, res);
    return {
      data: Buffer.from(await res.arrayBuffer()),
      filename: res.headers.get("content-disposition") ?? undefined,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  }

  /**
   * Import a `.md`, `.zip` or `.skill` file as new skill(s), in one transaction. 201 → one skill, or
   * `{skills: [...]}` for a Claude plugin ZIP.
   */
  importSkill(projectId: number, data: Uint8Array, filename: string): Promise<EliteaSkillDetails | { skills: EliteaSkillDetails[] }> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)]), filename);
    return this.request("POST", `/api/v2/elitea_core/skill_import/prompt_lib/${projectId}`, { form, dispatcher: longWaitDispatcher() });
  }

  // -------------------------------------------------------------------------------------------
  // Export, import and fork (#7980)
  // -------------------------------------------------------------------------------------------

  /**
   * Agents and pipelines as EliteA exports them (`export_import`): JSON (the bundle), or with
   * `format: "md"` an `.md` (one entity, no dependencies) or a ZIP; `filename` from Content-Disposition.
   */
  async exportApplications(
    projectId: number,
    ids: number[],
    opts: { format?: "json" | "md"; versionIds?: number[]; fork?: boolean; asFile?: boolean } = {},
  ): Promise<{ data: Buffer; filename?: string; contentType?: string }> {
    const url = `/api/v2/elitea_core/export_import/prompt_lib/${projectId}/${ids.join(",")}`;
    const query = {
      format: opts.format === "md" ? "md" : undefined,
      // The file the UI downloads: the same JSON, indented.
      as_file: opts.asFile ? "true" : undefined,
      follow_version_ids: opts.versionIds?.length ? opts.versionIds.join(",") : undefined,
      // The route checks the key only (`'fork' in request.args`), as the UI sends it.
      fork: opts.fork ? "true" : undefined,
    };
    const res = await this.send("GET", url, { binary: true, query, dispatcher: longWaitDispatcher() });
    if (!res.ok) return this.fail("GET", url, res);
    return {
      data: Buffer.from(await res.arrayBuffer()),
      filename: res.headers.get("content-disposition") ?? undefined,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  }

  /** Toolkits as EliteA exports them (`export_toolkit`): `{toolkits, _metadata}`; the bytes as sent. */
  async exportToolkits(projectId: number, ids: number[], opts: { fork?: boolean; asFile?: boolean } = {}): Promise<{ data: Buffer; filename?: string }> {
    const url = `/api/v2/elitea_core/export_toolkit/prompt_lib/${projectId}/${ids.join(",")}`;
    const query = { fork: opts.fork ? "true" : undefined, as_file: opts.asFile ? "true" : undefined };
    const res = await this.send("GET", url, { binary: true, query });
    if (!res.ok) return this.fail("GET", url, res);
    return { data: Buffer.from(await res.arrayBuffer()), filename: res.headers.get("content-disposition") ?? undefined };
  }

  /** One skill version as the fork payload (`skill_export_fork`): `{skills: [payload]}`. */
  skillExportFork(projectId: number, skillId: number, versionId?: number): Promise<{ skills: Array<Record<string, unknown>> }> {
    return this.request("GET", `/api/v2/elitea_core/skill_export_fork/prompt_lib/${projectId}/${skillId}${versionId === undefined ? "" : `/${versionId}`}`);
  }

  /**
   * A write that answers `{result, errors}` with 201 (all), 207 (some), 200 or 400 (none): the
   * answer and its status. A 400 without that body (and every other status) is the usual error;
   * no answer within `timeoutMs` is a NoAnswerError.
   */
  private async importLike(method: HttpMethod, path: string, body: unknown, timeoutMs = IMPORT_TIMEOUT_MS): Promise<{ status: number; answer: ImportAnswerBody }> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await this.readImportAnswer(method, path, await this.send(method, path, { body, dispatcher: longWaitDispatcher(), signal }));
    } catch (err) {
      if (signal.aborted && !(err instanceof EliteaError || err instanceof AuthError)) throw new NoAnswerError(timeoutMs);
      throw err;
    }
  }

  private async readImportAnswer(method: HttpMethod, path: string, res: Response): Promise<{ status: number; answer: ImportAnswerBody }> {
    if (res.ok || res.status === 400) {
      const text = await res.text();
      let answer: unknown;
      try {
        answer = text ? JSON.parse(text) : undefined;
      } catch {
        answer = undefined;
      }
      const shaped = Boolean(answer) && typeof answer === "object" && ("result" in (answer as object) || "errors" in (answer as object));
      if (res.ok || shaped) return { status: res.status, answer: (shaped ? answer : {}) as ImportAnswerBody };
      return this.fail(method, path, new Response(text, { status: res.status, headers: res.headers }));
    }
    return this.fail(method, path, res);
  }

  /** `import_wizard`: the flat list of items (each with `entity`), created in the project. */
  importWizard(projectId: number, items: unknown[]): Promise<{ status: number; answer: ImportAnswerBody }> {
    return this.importLike("POST", `/api/v2/elitea_core/import_wizard/prompt_lib/${projectId}`, items);
  }

  /** `fork`: `{main_entity, applications, skills?}` made with `fork=true`, into `projectId`. */
  fork(projectId: number, body: Record<string, unknown>): Promise<{ status: number; answer: ImportAnswerBody }> {
    return this.importLike("POST", `/api/v2/elitea_core/fork/prompt_lib/${projectId}`, body);
  }

  /** `fork_toolkit`: `{toolkits}` into `projectId`; answers `already_exists` too. */
  forkToolkits(projectId: number, toolkits: unknown[]): Promise<{ status: number; answer: ImportAnswerBody }> {
    return this.importLike("POST", `/api/v2/elitea_core/fork_toolkit/prompt_lib/${projectId}`, { toolkits }, TOOLKIT_FORK_TIMEOUT_MS);
  }

  /** `conversation_export?summary=true`: counts and size, no file. */
  conversationExportSummary(projectId: number, conversationId: number): Promise<ChatExportSummary> {
    return this.request("GET", `/api/v2/elitea_core/conversation_export/prompt_lib/${projectId}/${conversationId}`, { query: { summary: "true" } });
  }

  /** `conversation_export`: the file as a response to stream (the caller reads the body). */
  async exportConversation(projectId: number, conversationId: number, opts: { attachments: boolean; signal?: AbortSignal }): Promise<Response> {
    const url = `/api/v2/elitea_core/conversation_export/prompt_lib/${projectId}/${conversationId}`;
    const res = await this.send("GET", url, {
      binary: true,
      query: { include_attachments: opts.attachments ? "true" : "false" },
      signal: opts.signal,
      dispatcher: longWaitDispatcher(),
    });
    if (!res.ok) return this.fail("GET", url, res);
    return res;
  }

  /** One part of a chat upload: 202 `{status: "chunk_received"}`, and the last one 200 → the preview. */
  uploadConversationPart(projectId: number, form: FormData, signal?: AbortSignal): Promise<ChatImportPreview | { status: "chunk_received" }> {
    return this.request("POST", `/api/v2/elitea_core/conversation_import/prompt_lib/${projectId}`, { form, signal, dispatcher: longWaitDispatcher() });
  }

  /** Create the chat from the upload. The server discards the upload either way. */
  commitConversationImport(
    projectId: number,
    importId: string,
    body: { selected_attachments: string[]; skip_participants: number[] },
  ): Promise<{ conversation: { id: number; name: string; [key: string]: unknown }; failed_attachments?: string[] }> {
    return this.request("PUT", `/api/v2/elitea_core/conversation_import/prompt_lib/${projectId}/${encodeURIComponent(importId)}`, {
      body,
      dispatcher: longWaitDispatcher(),
    });
  }

  /** Drop an upload that was not imported (204, also for one already gone). */
  async discardConversationImport(projectId: number, importId: string): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/conversation_import/prompt_lib/${projectId}/${encodeURIComponent(importId)}`);
  }

  /**
   * The project's skills, newest first, all pages. `query` searches name and description on the
   * server; tags (ids) must all match; statuses and the author match any version.
   */
  async listSkills(
    projectId: number,
    opts: { query?: string; tagIds?: number[]; statuses?: string[]; authorId?: number; maxTotal?: number; pageSize?: number; ids?: number[] } = {},
  ): Promise<EliteaSkill[]> {
    const pageSize = opts.pageSize ?? 100;
    const max = opts.maxTotal ?? Infinity;
    const paramsFor = (limit: number, offset: number) => {
      const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (opts.query) params.set("query", opts.query);
      if (opts.tagIds?.length) params.set("tags", opts.tagIds.join(","));
      if (opts.statuses?.length) params.set("statuses", opts.statuses.join(","));
      if (opts.authorId !== undefined) params.set("author_id", String(opts.authorId));
      return params;
    };
    if (opts.ids) {
      return byIdChunks(opts.ids, opts.maxTotal, async (chunk) => {
        const params = paramsFor(chunk.length, 0);
        params.set("ids", chunk.join(","));
        return (await this.get<{ rows: EliteaSkill[] }>(`/api/v2/elitea_core/skills/prompt_lib/${projectId}?${params}`)).rows;
      });
    }
    const skills: EliteaSkill[] = [];
    for (;;) {
      const limit = Math.min(pageSize, max - skills.length);
      if (limit <= 0) return skills;
      const params = paramsFor(limit, skills.length);
      const page = await this.get<{ total: number; rows: EliteaSkill[] }>(`/api/v2/elitea_core/skills/prompt_lib/${projectId}?${params}`);
      skills.push(...page.rows);
      if (page.rows.length === 0 || skills.length >= page.total) return skills;
    }
  }

  /** The skill, its versions and one version in full (the default one without `versionId`). */
  getSkill(projectId: number, skillId: number, versionId?: number): Promise<EliteaSkillDetails> {
    return this.get<EliteaSkillDetails>(`/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}${versionId === undefined ? "" : `/${versionId}`}`);
  }

  /** New skill with exactly one version, named base. 201 → the skill with `version_details`. */
  createSkill(projectId: number, body: Record<string, unknown>): Promise<EliteaSkillDetails> {
    return this.request<EliteaSkillDetails>("POST", `/api/v2/elitea_core/skills/prompt_lib/${projectId}`, { body });
  }

  /** The skill's own fields (description, meta); no version selector. 200 → the skill. */
  updateSkill(projectId: number, skillId: number, body: Record<string, unknown>): Promise<EliteaSkillDetails> {
    return this.request<EliteaSkillDetails>("PUT", `/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}`, { body });
  }

  /** One version: `{version: {…}}` with only the fields to write. 200 → the version. */
  updateSkillVersion(projectId: number, skillId: number, versionId: number, fields: Record<string, unknown>): Promise<SkillVersion> {
    return this.request<SkillVersion>("PUT", `/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}/${versionId}`, { body: { version: fields } });
  }

  /** New (non-base) version; `files_from_version_id` copies that version's bundled files. 201 → the version. */
  createSkillVersion(projectId: number, skillId: number, body: Record<string, unknown>): Promise<SkillVersion> {
    return this.request<SkillVersion>("POST", `/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}`, { body });
  }

  setSkillDefaultVersion(projectId: number, skillId: number, versionId: number): Promise<EliteaSkillDetails> {
    return this.request<EliteaSkillDetails>("PATCH", `/api/v2/elitea_core/skill_default_version/prompt_lib/${projectId}/${skillId}`, {
      body: { version_id: versionId },
    });
  }

  /** The whole skill (204), or one version with `versionId`. */
  async deleteSkill(projectId: number, skillId: number, versionId?: number): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/skill/prompt_lib/${projectId}/${skillId}`, {
      query: { version_id: versionId },
    });
  }

  /**
   * Run one version alone and wait (sync): its instructions are the system prompt, no tools.
   * EliteA holds the request open until the run ends; `signal` stops waiting (the run goes on).
   */
  async runSkill(
    projectId: number,
    skillId: number,
    versionId: number,
    body: { user_input: string; llm_settings?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<SkillRunResponse> {
    const dispatcher = longWaitDispatcher();
    const path = `/api/v2/elitea_core/skill_predict/prompt_lib/${projectId}/${skillId}/${versionId}`;
    try {
      const res = await this.send("POST", path, { body: { ...body, return_chat_history: true }, signal, dispatcher });
      // A run that failed or timed out on EliteA is a 400 carrying the run (run_id, error): its outcome.
      if (res.status === 400) {
        const text = await res.text();
        let run: unknown;
        try {
          run = JSON.parse(text);
        } catch {
          run = undefined;
        }
        if (run && typeof run === "object" && "run_id" in run) return run as SkillRunResponse;
        return this.fail("POST", path, new Response(text, { status: 400, headers: res.headers }));
      }
      if (!res.ok) return this.fail("POST", path, res);
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as SkillRunResponse;
    } finally {
      void (dispatcher as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Folders (#7997): the social plugin's entity folders, shared across the project
  // -------------------------------------------------------------------------------------------

  /** Folders of one type, by name; the caller's no-access folders are left out. No paging. */
  async listFolders(projectId: number, entityType: ApiFolderType, opts: { query?: string; includeCounts?: boolean } = {}): Promise<Folder[]> {
    const res = await this.request<{ folders?: Folder[] }>("GET", `/api/v2/social/folders/prompt_lib/${projectId}`, {
      query: { entity_type: entityType, query: opts.query || undefined, include_counts: opts.includeCounts ? "true" : undefined },
    });
    return res.folders ?? [];
  }

  /** One folder with its `access_level`; not found or no access → 404. No item count. */
  getFolder(projectId: number, folderId: number): Promise<Folder> {
    return this.get<Folder>(`/api/v2/social/folder/prompt_lib/${projectId}/${folderId}`);
  }

  createFolder(projectId: number, entityType: ApiFolderType, name: string): Promise<Folder> {
    return this.request<Folder>("POST", `/api/v2/social/folders/prompt_lib/${projectId}`, { body: { name, entity_type: entityType } });
  }

  /** Only `name` is sent: `meta` would replace the folder's meta whole and drop its pin. */
  renameFolder(projectId: number, folderId: number, name: string): Promise<Folder> {
    return this.request<Folder>("PUT", `/api/v2/social/folder/prompt_lib/${projectId}/${folderId}`, { body: { name } });
  }

  pinFolder(projectId: number, folderId: number, pinned: boolean): Promise<Folder> {
    return this.request<Folder>("PATCH", `/api/v2/social/folder/prompt_lib/${projectId}/${folderId}`, { body: { is_pinned: pinned } });
  }

  /** 204; the items stay, in no folder. */
  async deleteFolder(projectId: number, folderId: number): Promise<void> {
    await this.request("DELETE", `/api/v2/social/folder/prompt_lib/${projectId}/${folderId}`);
  }

  /** One item into a folder (leaving its old one), or out of its folder with `folderId` null. */
  async moveToFolder(projectId: number, entityType: ApiFolderType, entityId: number, folderId: number | null): Promise<void> {
    await this.request("PUT", `/api/v2/social/move_to_folder/prompt_lib/${projectId}`, {
      body: { entity_type: entityType, entity_id: entityId, folder_id: folderId },
    });
  }

  /** A folder's items, every page (100 per request), by name. `limit` reads just the first page. */
  async listFolderItems(projectId: number, folderId: number, opts: { limit?: number } = {}): Promise<{ total: number; items: FolderItem[] }> {
    const items: FolderItem[] = [];
    for (;;) {
      const limit = opts.limit ?? 100;
      const page = await this.request<{ total: number; items: FolderItem[] }>("GET", `/api/v2/social/folder_items/prompt_lib/${projectId}/${folderId}`, {
        query: { sort_by: "name", limit: String(limit), offset: String(items.length) },
      });
      items.push(...page.items);
      if (opts.limit !== undefined || page.items.length === 0 || items.length >= page.total) return { total: page.total, items };
    }
  }

  /** Tags used in the project; the list API filters by tag id, not name. */
  async listTags(projectId: number): Promise<EliteaTag[]> {
    const res = await this.get<{ rows: EliteaTag[] }>(`/api/v2/elitea_core/tags/prompt_lib/${projectId}`);
    return res.rows.map(({ id, name }) => ({ id, name }));
  }

  /** Private conversation with one agent; EliteA adds the user's own participant. */
  createConversation(
    projectId: number,
    opts: { name: string; agentId: number; versionId?: number; variables?: AgentVariable[] },
  ): Promise<AgentConversation> {
    const settings = {
      ...(opts.versionId === undefined ? {} : { version_id: opts.versionId }),
      ...(opts.variables === undefined ? {} : { variables: opts.variables }),
    };
    return this.request<AgentConversation>("POST", `/api/v2/elitea_core/conversations/prompt_lib/${projectId}`, { body: {
      name: opts.name,
      is_private: true,
      participants: [
        {
          entity_name: "application",
          entity_meta: { id: opts.agentId, project_id: projectId },
          ...(Object.keys(settings).length === 0 ? {} : { entity_settings: settings }),
        },
      ],
    } });
  }

  /**
   * One conversation with its participants. An id that does not exist, is in another project or
   * is another user's private chat is a 400 "No such conversation with id N" (not 404).
   */
  getConversation(projectId: number, conversationId: number): Promise<AgentConversation> {
    return this.get<AgentConversation>(
      `/api/v2/elitea_core/conversation/prompt_lib/${projectId}/${conversationId}?messages_limit=0`,
    );
  }

  /**
   * The user's chat list, as the web UI shows it: public chats of the project and private ones the
   * user takes part in (all of them for a project admin), most recently updated first. Pages of
   * at most 100 (the server's cap) are read until `limit` rows.
   */
  async listConversations(projectId: number, opts: { query?: string; limit: number }): Promise<{ total: number; rows: ConversationRow[] }> {
    const PAGE = 100;
    const rows: ConversationRow[] = [];
    let total = 0;
    for (;;) {
      const limit = Math.min(PAGE, opts.limit - rows.length);
      if (limit <= 0) return { total, rows };
      const page = await this.request<{ total: number; rows: ConversationRow[] }>("GET", `/api/v2/elitea_core/conversations/prompt_lib/${projectId}`, {
        query: { query: opts.query || undefined, limit, offset: rows.length, sort_by: "updated_at", sort_order: "desc" },
      });
      total = page.total;
      rows.push(...page.rows);
      if (page.rows.length === 0 || rows.length >= total) return { total, rows };
    }
  }

  /** 204. Only the author or a project admin may (403 otherwise); the chat's skill-script files go with it. */
  async deleteConversation(projectId: number, conversationId: number): Promise<void> {
    await this.request("DELETE", `/api/v2/elitea_core/conversation/prompt_lib/${projectId}/${conversationId}`);
  }

  /** Start the agent's reply in the background; poll `recentMessages` for it. */
  sendMessage(
    projectId: number,
    conversationUuid: string,
    participantId: number,
    text: string,
  ): Promise<{ request_message_group_id: number; response_message_group_id: number }> {
    return this.request("POST", `/api/v2/elitea_core/messages/prompt_lib/${projectId}/${conversationUuid}`, {
      body: { user_input: text, participant_id: participantId, await_task_timeout: 0, return_task_id: true },
    });
  }

  /** Newest message groups first. Takes the numeric conversation id (a uuid gives HTTP 500). */
  async recentMessages(projectId: number, conversationId: number, limit = 5): Promise<MessageGroup[]> {
    return (await this.listMessages(projectId, conversationId, { limit })).rows;
  }

  /**
   * One page of message groups, newest first. An unknown id is an empty page, not an error:
   * check the conversation with `getConversation` first.
   */
  listMessages(projectId: number, conversationId: number, page: { limit: number; offset?: number }): Promise<{ total: number; rows: MessageGroup[] }> {
    return this.request("GET", `/api/v2/elitea_core/messages/prompt_lib/${projectId}/${conversationId}`, {
      query: { limit: page.limit, offset: page.offset || undefined },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Artifacts (artifacts plugin, api/v2). Query values that the platform unquotes a second time
  // (`filename`, `old_name`, `new_name`) are encoded once more here, so a name reaches it as typed.
  // -------------------------------------------------------------------------------------------

  /** Buckets, sorted by name; the platform-managed skill-files bucket is never listed. */
  async listBuckets(projectId: number, opts: { withSize?: boolean } = {}): Promise<Bucket[]> {
    const page = await this.request<{ total: number; rows: Bucket[] }>("GET", `/api/v2/artifacts/buckets/default/${projectId}`, {
      query: { with_size: opts.withSize === false ? "false" : undefined },
    });
    return page.rows ?? [];
  }

  /** 200 `{message, id, name}`: `name` is the stored name (lower case, `_` and spaces removed). */
  createBucket(projectId: number, name: string, retention?: Retention): Promise<{ message?: string; id?: string; name?: string }> {
    return this.request("POST", `/api/v2/artifacts/buckets/default/${projectId}`, { body: { name, ...retention } });
  }

  /** New retention; an unknown bucket is not refused (check it first). */
  async setBucketRetention(projectId: number, name: string, retention: Retention): Promise<void> {
    await this.request("PUT", `/api/v2/artifacts/buckets/default/${projectId}`, { body: { name, ...retention } });
  }

  /**
   * The bucket and all its files, through the files route without names: unlike the buckets
   * route it checks the user's bucket-level write permission and the platform-managed buckets.
   */
  async deleteBucket(projectId: number, bucket: string): Promise<void> {
    await this.request("DELETE", `/api/v2/artifacts/artifacts/default/${projectId}/${encodeURIComponent(bucket)}`);
  }

  /** Every file of a bucket (no paging); an unknown bucket is 400 on most storage engines. */
  async listArtifacts(projectId: number, bucket: string): Promise<ArtifactList> {
    return this.request<ArtifactList>("GET", `/api/v2/artifacts/artifacts/default/${projectId}/${encodeURIComponent(bucket)}`);
  }

  /** One multipart file. The bucket must exist: the platform would create it without a retention. */
  uploadArtifact(projectId: number, bucket: string, file: Blob, filename: string, opts: { overwrite: boolean }): Promise<UploadedArtifact> {
    const form = new FormData();
    form.append("file", file, filename);
    return this.request<UploadedArtifact>("POST", `/api/v2/artifacts/artifacts/default/${projectId}/${encodeURIComponent(bucket)}`, {
      form,
      query: { overwrite: opts.overwrite ? "true" : "false" },
      dispatcher: longWaitDispatcher(),
    });
  }

  /** The file as a streaming response (2xx only); a missing file is 400 "File was not found". */
  async downloadArtifact(projectId: number, bucket: string, name: string, signal?: AbortSignal): Promise<Response> {
    const path = `/api/v2/artifacts/artifact/default/${projectId}/${encodeURIComponent(bucket)}/${name.split("/").map(encodeURIComponent).join("/")}`;
    const res = await this.send("GET", path, { binary: true, dispatcher: longWaitDispatcher(), ...(signal ? { signal } : {}) });
    if (res.ok) return res;
    return this.fail("GET", path, res);
  }

  /** One file; a missing one is not refused on every engine (check the list first). */
  async deleteArtifact(projectId: number, bucket: string, name: string): Promise<void> {
    await this.request("DELETE", `/api/v2/artifacts/artifact/default/${projectId}/${encodeURIComponent(bucket)}`, {
      query: { filename: encodeURIComponent(name) },
    });
  }

  /** Same folder only. 400 bad name, 404 no source, 409 the new name exists. */
  async renameArtifact(projectId: number, bucket: string, oldName: string, newName: string): Promise<void> {
    await this.request("PUT", `/api/v2/artifacts/artifact/default/${projectId}/${encodeURIComponent(bucket)}`, {
      query: { old_name: encodeURIComponent(oldName), new_name: encodeURIComponent(newName) },
    });
  }
}

/** `expiration_measure` + `expiration_value` of the buckets API. */
/** `{result, errors[, already_exists]}` of import_wizard, fork and fork_toolkit; entries carry `index`. */
export interface ImportAnswerBody {
  result?: Record<string, unknown>;
  errors?: Record<string, unknown>;
  already_exists?: Record<string, unknown>;
}

/** `conversation_export?summary=true`; the storage counts are null when storage could not be checked. */
export interface ChatExportSummary {
  messages_count: number;
  attachments_count: number;
  available_count: number | null;
  missing_count: number | null;
  total_size: number | null;
}

/** The preview a chat upload answers with. */
export interface ChatImportPreview {
  import_id: string;
  name: string;
  messages_count: number;
  exported_at?: string | null;
  include_attachments?: boolean;
  attachments_referenced?: number;
  attachments?: Array<{ export_path: string; name: string; size?: number; kind?: string; available?: boolean; too_large?: boolean; max_size_mb?: number }>;
  participants?: Array<{ id: number; entity_name?: string; name: string; status: "same" | "name_only" | "not_found"; target_name?: string | null; same_as?: number | null }>;
}

export interface Retention {
  expiration_measure: "days" | "weeks" | "months" | "years";
  expiration_value: number;
}

/** A bucket row: `size` is the platform's human string, stored and recalculated (not live). */
export interface Bucket {
  name: string;
  tags?: Record<string, string>;
  id?: string;
  size?: string;
  /** null: not measured yet. */
  size_updated_at?: string | null;
  [key: string]: unknown;
}

export interface ArtifactFile {
  name: string;
  /** The platform's human string ("2K", "1.2M"). */
  size?: string;
  modified?: string;
  [key: string]: unknown;
}

export interface ArtifactList {
  retention_policy?: Retention | null;
  total?: number;
  rows: ArtifactFile[];
}

export interface UploadedArtifact {
  message?: string;
  filepath?: string;
  bucket?: string;
  filename?: string;
  size?: string;
  [key: string]: unknown;
}

/** EliteA sends an invalid token to its login page instead of answering 401. */
export function isLoginRedirect(location: string): boolean {
  return /forward-auth|access_denied|login/.test(location);
}

/** The body of `test_toolkit_tool`: the saved toolkit, the tool and its parameters. */
function toolRunBody(toolkit: Pick<Toolkit, "id" | "type" | "toolkit_name" | "settings">, tool: string, params: Record<string, unknown>): Record<string, unknown> {
  return {
    toolkit_config: { toolkit_id: toolkit.id, type: toolkit.type, toolkit_name: toolkit.toolkit_name ?? undefined, settings: toolkit.settings },
    tool_name: tool,
    tool_params: params,
  };
}

function withQuery(path: string, query: RequestOptions["query"]): string {
  const entries = Object.entries(query ?? {}).filter(([, v]) => v !== undefined) as Array<[string, string | number | boolean]>;
  if (entries.length === 0) return path;
  const params = new URLSearchParams(entries.map(([k, v]) => [k, String(v)]));
  return `${path}${path.includes("?") ? "&" : "?"}${params}`;
}

/** Human name for a project; personal projects are named project_user_<id> in EliteA. */
export function projectName(project: EliteaProject, user?: EliteaUser): string {
  return user && project.id === user.personal_project_id ? "Personal" : project.name;
}

export function projectLabel(project: EliteaProject, user?: EliteaUser): string {
  return `${projectName(project, user)} (${project.id})`;
}

import { type EliteaClient, EliteaError, type HttpMethod } from "./elitea.js";
import { notFoundError } from "./errors.js";
import { type Refusal, type RunDetail, type ScheduleRow, type ScheduleRun, parseRefusal, refusalText } from "./schedulesCore.js";

/**
 * The Schedules API of elitea_core (story #7978): every route is
 * `/api/v2/elitea_core/schedules/prompt_lib/<project_id>[tail]` (api/v2/schedules.py ROUTES).
 * Refusals are `{code, error, field?, …}`; the extra keys (fingerprint, sensitive tools, the
 * Connections rows, active_run_id) are kept on `ScheduleRefusal` for the commands.
 */

export const NO_SCHEDULES_API = "This EliteA server has no Schedules API";
/** The page size the list and runs routes accept at most. */
export const PAGE = 100;

/**
 * A Schedules refusal: the platform's text (`<field>: <message>`) and its body. The exit code comes
 * from the status as for any platform error (400/409/422 → 6, 403 → 4, 404 → 5, 503 → 1).
 */
export class ScheduleRefusal extends EliteaError {
  constructor(
    readonly refusal: Refusal,
    message: string,
  ) {
    super(message, refusal.status, refusal.code, { text: refusal.error, fields: [], field: refusal.field });
    this.name = "ScheduleRefusal";
  }

  /** The same refusal with lines added under the platform's text (the rows, a hint). */
  withLines(...lines: Array<string | undefined>): ScheduleRefusal {
    return new ScheduleRefusal(this.refusal, [this.message, ...lines.filter((l): l is string => Boolean(l))].join("\n"));
  }
}

export interface ListFilters {
  trigger_kind: "cron" | "webhook";
  entity_type?: string;
  entity_id?: number;
  status?: string;
  enabled?: boolean;
  search?: string;
  webhook_type?: string;
  sort_by?: string;
  sort_order?: string;
}

export interface RunFilters {
  status?: string;
  trigger?: string;
}

/** What a Test Run list or detail names: an agent or pipeline, or a toolkit and an index. */
export type TestRunTarget = { application_id: number } | { toolkit_id: number; index_name: string };

type Query = Record<string, string | number | boolean | undefined>;

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export class SchedulesApi {
  constructor(
    readonly client: EliteaClient,
    readonly projectId: number,
  ) {}

  private path(tail: string): string {
    return `/api/v2/elitea_core/schedules/prompt_lib/${this.projectId}${tail}`;
  }

  /** One call; refusals with a `code` become `ScheduleRefusal`, the rest the client's usual errors. */
  async call<T>(method: HttpMethod, tail: string, opts: { body?: unknown; query?: Query } = {}, retried = false): Promise<T> {
    const path = this.path(tail);
    const res = await this.client.send(method, path, { body: opts.body, query: opts.query });
    if (res.ok) {
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }
    const text = await res.text().catch(() => "");
    const refusal = parseRefusal(res.status, text);
    // An older server: the route does not exist, so Flask answers its own HTML 404 page (AC-35).
    // A JSON 404 is the API's own answer and goes the usual way.
    if (res.status === 404 && !refusal.code && !isJson(text)) throw notFoundError(NO_SCHEDULES_API);
    if (refusal.code && [400, 404, 409, 413, 422].includes(res.status)) throw new ScheduleRefusal(refusal, refusalText(refusal) ?? refusal.code);
    // "Only the owner can edit this webhook", "Only the new owner can switch …": the platform's text.
    // A scoped-token refusal keeps the client's text, which names the operation the token needs.
    if (res.status === 403 && refusal.code && refusal.error && !refusal.code.startsWith("TOKEN_SCOPE_")) throw new ScheduleRefusal(refusal, refusal.error);
    // The secret store or the Test Run table: the platform's own text, exit 1 (AC-29).
    if (res.status === 503 && refusal.code && refusal.error && method !== "GET") throw new ScheduleRefusal(refusal, refusal.error);
    if (res.status === 503 && method === "GET" && !retried) {
      const wait = Math.min(Number(res.headers.get("retry-after")) || 5, 30);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      return this.call<T>(method, tail, opts, true);
    }
    return this.client.fail(method, path, new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers }));
  }

  /** One page of the list: `{total, rows, run_without_asking_allowed}`. */
  list(filters: ListFilters, limit: number, offset: number): Promise<{ total: number; rows: ScheduleRow[]; run_without_asking_allowed?: boolean }> {
    return this.call("GET", "", { query: { ...filters, limit, offset } as Query });
  }

  /** Every row of the list (pages of 100), or the first `max`. */
  async listAll(filters: ListFilters, max = Infinity): Promise<ScheduleRow[]> {
    const rows: ScheduleRow[] = [];
    for (;;) {
      const limit = Math.min(PAGE, max - rows.length);
      if (limit <= 0) return rows;
      const page = await this.list(filters, limit, rows.length);
      rows.push(...page.rows);
      if (page.rows.length === 0 || rows.length >= page.total) return rows;
    }
  }

  read(id: number): Promise<ScheduleRow> {
    return this.call("GET", `/${id}`);
  }

  create(body: Record<string, unknown>): Promise<ScheduleRow & { secret?: string }> {
    return this.call("POST", "", { body });
  }

  edit(id: number, body: Record<string, unknown>): Promise<ScheduleRow> {
    return this.call("PUT", `/${id}`, { body });
  }

  async remove(id: number): Promise<void> {
    await this.call("DELETE", `/${id}`);
  }

  pause(id: number): Promise<ScheduleRow> {
    return this.call("POST", `/${id}/pause`);
  }

  resume(id: number): Promise<ScheduleRow> {
    return this.call("POST", `/${id}/resume`);
  }

  /** Run now (`{trigger: "manual"}`) or a webhook's sample run (`{trigger: "test", payload}`); 202 `{run_id}`. */
  run(id: number, body: { trigger: "manual" } | { trigger: "test"; payload: string }): Promise<{ run_id: number }> {
    return this.call("POST", `/${id}/run`, { body });
  }

  runs(id: number, filters: RunFilters, limit: number, offset: number): Promise<{ total: number; rows: ScheduleRun[] }> {
    return this.call("GET", `/${id}/runs`, { query: { ...filters, limit, offset } });
  }

  runDetail(id: number, runId: number): Promise<RunDetail> {
    return this.call("GET", `/${id}/runs/${runId}`);
  }

  decide(id: number, runId: number, action: "approve" | "reject"): Promise<{ run_id: number; status: string }> {
    return this.call("POST", `/${id}/runs/${runId}/decision`, { body: { action } });
  }

  secret(id: number, body: { mode: "rotate" | "regenerate"; signing_secret_value?: string }): Promise<ScheduleRow & { secret?: string }> {
    return this.call("POST", `/${id}/secret`, { body });
  }

  testRun(body: Record<string, unknown>): Promise<{ run_id: number }> {
    return this.call("POST", "/test_run", { body });
  }

  testRuns(target: TestRunTarget, filters: RunFilters, limit: number, offset: number): Promise<{ total: number; rows: ScheduleRun[] }> {
    return this.call("GET", "/test_run", { query: { ...target, ...filters, limit, offset } });
  }

  testRunDetail(runId: number, target: TestRunTarget): Promise<RunDetail> {
    return this.call("GET", `/test_run/${runId}`, { query: target });
  }

  decideTestRun(runId: number, action: "approve" | "reject"): Promise<{ run_id: number; status: string }> {
    return this.call("POST", `/test_run/${runId}/decision`, { body: { action } });
  }

  /** Every run, newest first, in pages of 100, until `max` rows or none are left. */
  async allRuns(page: (limit: number, offset: number) => Promise<{ total: number; rows: ScheduleRun[] }>, max: number): Promise<{ total: number; rows: ScheduleRun[] }> {
    const rows: ScheduleRun[] = [];
    let total = 0;
    for (;;) {
      const limit = Math.min(PAGE, max - rows.length);
      if (limit <= 0) return { total, rows };
      const got = await page(limit, rows.length);
      total = got.total;
      rows.push(...got.rows);
      if (got.rows.length === 0 || rows.length >= got.total) return { total, rows };
    }
  }
}

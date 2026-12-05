import { createClient, type Client, type InValue } from "@libsql/client";

/**
 * طبقة قاعدة البيانات — Turso (libSQL عبر HTTP) إلزامية للتوافق مع Vercel serverless
 * (لا ملفات SQLite محلية في الإنتاج). عميل واحد على مستوى العملية، والمخطط يُنشأ
 * عند أول وصول عبر CREATE TABLE IF NOT EXISTS فلا حاجة لأداة migrations.
 */
let client: Client | null = null;
let schemaPromise: Promise<void> | null = null;

export function getTurso(): Client {
  if (!client) {
    const url = process.env.TURSO_DATABASE_URL;
    const authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url || !authToken) {
      throw new Error("متغيرات Turso غير مضبوطة: TURSO_DATABASE_URL و TURSO_AUTH_TOKEN إلزاميان");
    }
    client = createClient({ url, authToken });
  }
  return client;
}

export async function ensureSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const db = getTurso();
      await db.batch(
        [
          `CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  provider TEXT,
  provider_task_id TEXT,
  key_id TEXT,
  model TEXT NOT NULL,
  type TEXT NOT NULL,
  prompt TEXT DEFAULT '',
  params_json TEXT DEFAULT '{}',
  status TEXT NOT NULL,
  progress INTEGER DEFAULT 0,
  result_urls_json TEXT,
  error_message TEXT,
  attempts_json TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  completed_at TEXT
)`,
          `CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT DEFAULT '',
  api_key TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  usage_count INTEGER DEFAULT 0,
  success_count INTEGER DEFAULT 0,
  fail_count INTEGER DEFAULT 0,
  last_used_at TEXT,
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT DEFAULT (datetime('now'))
)`,
        ],
        "write",
      );
    })().catch((err) => {
      // نسمح بإعادة المحاولة في الطلب القادم إن فشل الإنشاء مؤقتًا
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

export async function dbHealthy(): Promise<boolean> {
  try {
    await ensureSchema();
    await getTurso().execute("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

/* ───────────────────────────── أنواع الصفوف ───────────────────────────── */

export interface TaskRow {
  id: string;
  provider: string | null;
  provider_task_id: string | null;
  key_id: string | null;
  model: string;
  type: string; // image | video | merge
  prompt: string;
  params_json: string;
  status: string; // pending | processing | completed | failed
  progress: number;
  result_urls_json: string | null;
  error_message: string | null;
  attempts_json: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ApiKeyRow {
  id: string;
  provider: string;
  label: string;
  api_key: string;
  status: string; // active | exhausted | disabled
  usage_count: number;
  success_count: number;
  fail_count: number;
  last_used_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapTask(row: any): TaskRow {
  return {
    id: String(row.id),
    provider: row.provider ?? null,
    provider_task_id: row.provider_task_id ?? null,
    key_id: row.key_id ?? null,
    model: String(row.model ?? ""),
    type: String(row.type ?? ""),
    prompt: String(row.prompt ?? ""),
    params_json: String(row.params_json ?? "{}"),
    status: String(row.status ?? ""),
    progress: Number(row.progress ?? 0),
    result_urls_json: row.result_urls_json ?? null,
    error_message: row.error_message ?? null,
    attempts_json: String(row.attempts_json ?? "[]"),
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
    completed_at: row.completed_at ?? null,
  };
}

function mapKey(row: any): ApiKeyRow {
  return {
    id: String(row.id),
    provider: String(row.provider ?? ""),
    label: String(row.label ?? ""),
    api_key: String(row.api_key ?? ""),
    status: String(row.status ?? "active"),
    usage_count: Number(row.usage_count ?? 0),
    success_count: Number(row.success_count ?? 0),
    fail_count: Number(row.fail_count ?? 0),
    last_used_at: row.last_used_at ?? null,
    last_checked_at: row.last_checked_at ?? null,
    last_error: row.last_error ?? null,
    created_at: String(row.created_at ?? ""),
  };
}

/* ───────────────────────────── عمليات المهام ───────────────────────────── */

export interface NewTask {
  id: string;
  model: string;
  type: string;
  prompt: string;
  params_json: string;
  status: string;
  progress: number;
}

export async function insertTask(t: NewTask): Promise<void> {
  await ensureSchema();
  await getTurso().execute({
    sql: `INSERT INTO tasks (id, provider, provider_task_id, key_id, model, type, prompt, params_json, status, progress)
          VALUES (?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
    args: [t.id, t.model, t.type, t.prompt, t.params_json, t.status, t.progress] as InValue[],
  });
}

export async function getTask(id: string): Promise<TaskRow | null> {
  await ensureSchema();
  const rs = await getTurso().execute({
    sql: "SELECT * FROM tasks WHERE id = ? LIMIT 1",
    args: [id],
  });
  return rs.rows.length ? mapTask(rs.rows[0]) : null;
}

export interface TaskPatch {
  provider?: string | null;
  provider_task_id?: string | null;
  key_id?: string | null;
  status?: string;
  progress?: number;
  result_urls_json?: string | null;
  error_message?: string | null;
  params_json?: string;
}

/** تحديث جزئي — يضبط updated_at دائمًا وcompleted_at تلقائيًا عند الاكتمال */
export async function updateTask(id: string, patch: TaskPatch): Promise<void> {
  await ensureSchema();
  const sets: string[] = [];
  const args: InValue[] = [];
  const push = (col: string, val: InValue) => {
    sets.push(`${col} = ?`);
    args.push(val);
  };
  if (patch.provider !== undefined) push("provider", patch.provider);
  if (patch.provider_task_id !== undefined) push("provider_task_id", patch.provider_task_id);
  if (patch.key_id !== undefined) push("key_id", patch.key_id);
  if (patch.status !== undefined) push("status", patch.status);
  if (patch.progress !== undefined) push("progress", Math.max(0, Math.min(100, Math.round(patch.progress))));
  if (patch.result_urls_json !== undefined) push("result_urls_json", patch.result_urls_json);
  if (patch.error_message !== undefined) push("error_message", patch.error_message);
  if (patch.params_json !== undefined) push("params_json", patch.params_json);
  if (patch.status === "completed") sets.push("completed_at = datetime('now')");
  if (!sets.length) return;
  sets.push("updated_at = datetime('now')");
  args.push(id);
  await getTurso().execute({
    sql: `UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`,
    args,
  });
}

export interface AttemptEntry {
  provider: string;
  keyId: string;
  keyLabel: string;
  ok: boolean;
  errorClass?: string;
  error?: string;
  at: string;
}

/** إضافة محاولة إلى سجل المحاولات (قراءة-تعديل-كتابة؛ الحمل منخفض فلا تعارض يُذكر) */
export async function appendTaskAttempt(id: string, entry: AttemptEntry): Promise<void> {
  await ensureSchema();
  const t = await getTask(id);
  if (!t) return;
  let attempts: AttemptEntry[] = [];
  try {
    const parsed = JSON.parse(t.attempts_json || "[]");
    if (Array.isArray(parsed)) attempts = parsed;
  } catch {
    attempts = [];
  }
  attempts.push(entry);
  await getTurso().execute({
    sql: "UPDATE tasks SET attempts_json = ?, updated_at = datetime('now') WHERE id = ?",
    args: [JSON.stringify(attempts), id],
  });
}

export async function listRecentTasks(
  limit: number,
  filter?: { type?: string; status?: string },
): Promise<TaskRow[]> {
  await ensureSchema();
  const where: string[] = [];
  const args: InValue[] = [];
  if (filter?.type) {
    where.push("type = ?");
    args.push(filter.type);
  }
  if (filter?.status) {
    where.push("status = ?");
    args.push(filter.status);
  }
  const sql = `SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  args.push(Math.max(1, Math.min(50, Math.floor(limit))));
  const rs = await getTurso().execute({ sql, args });
  return rs.rows.map((r) => mapTask(r));
}

export interface TaskStats {
  total: number;
  completed: number;
  failed: number;
  processing: number;
}

export async function taskStats(): Promise<TaskStats> {
  await ensureSchema();
  const rs = await getTurso().execute("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status");
  const stats: TaskStats = { total: 0, completed: 0, failed: 0, processing: 0 };
  for (const row of rs.rows) {
    const n = Number(row.n ?? 0);
    stats.total += n;
    const s = String(row.status);
    if (s === "completed") stats.completed += n;
    else if (s === "failed") stats.failed += n;
    else stats.processing += n; // pending/processing كلها «جارية»
  }
  return stats;
}

/* ───────────────────────────── عمليات المفاتيح ───────────────────────────── */

export async function listApiKeys(): Promise<ApiKeyRow[]> {
  await ensureSchema();
  const rs = await getTurso().execute("SELECT * FROM api_keys ORDER BY created_at ASC, id ASC");
  return rs.rows.map((r) => mapKey(r));
}

export async function findApiKey(provider: string, apiKey: string): Promise<ApiKeyRow | null> {
  await ensureSchema();
  const rs = await getTurso().execute({
    sql: "SELECT * FROM api_keys WHERE provider = ? AND api_key = ? LIMIT 1",
    args: [provider, apiKey],
  });
  return rs.rows.length ? mapKey(rs.rows[0]) : null;
}

export async function getApiKeyById(id: string): Promise<ApiKeyRow | null> {
  await ensureSchema();
  const rs = await getTurso().execute({
    sql: "SELECT * FROM api_keys WHERE id = ? LIMIT 1",
    args: [id],
  });
  return rs.rows.length ? mapKey(rs.rows[0]) : null;
}

export async function insertApiKey(input: {
  id: string;
  provider: string;
  label: string;
  api_key: string;
}): Promise<void> {
  await ensureSchema();
  await getTurso().execute({
    sql: `INSERT INTO api_keys (id, provider, label, api_key) VALUES (?, ?, ?, ?)`,
    args: [input.id, input.provider, input.label, input.api_key],
  });
}

export async function setApiKeyStatus(id: string, status: "active" | "disabled"): Promise<void> {
  await ensureSchema();
  await getTurso().execute({
    sql: "UPDATE api_keys SET status = ? WHERE id = ?",
    args: [status, id],
  });
}

export async function deleteApiKey(id: string): Promise<void> {
  await ensureSchema();
  await getTurso().execute({
    sql: "DELETE FROM api_keys WHERE id = ?",
    args: [id],
  });
}

export async function bumpApiKey(
  id: string,
  opts: { ok: boolean; errorClass?: string; errorMessage?: string },
): Promise<void> {
  await ensureSchema();
  // العدادات تُحدَّث دائمًا مع كل محاولة (نجاح أو فشل)؛
  // النجاح يستعيد المفتاح المستنزف تلقائيًا إلى active (بعد شحن الرصيد يعود للعمل).
  // التصنيف disabled/exhausted يعلّم الحالة تلقائيًا حسب جدول 4.2.
  if (opts.ok) {
    await getTurso().execute({
      sql: `UPDATE api_keys SET
              usage_count = usage_count + 1,
              success_count = success_count + 1,
              last_used_at = datetime('now'),
              last_checked_at = datetime('now'),
              status = CASE WHEN status = 'exhausted' THEN 'active' ELSE status END
            WHERE id = ?`,
      args: [id],
    });
    return;
  }
  const cls = opts.errorClass ?? "";
  await getTurso().execute({
    sql: `UPDATE api_keys SET
            usage_count = usage_count + 1,
            fail_count = fail_count + 1,
            last_used_at = datetime('now'),
            last_checked_at = datetime('now'),
            last_error = ?,
            status = CASE
              WHEN ? = 'disabled' THEN 'disabled'
              WHEN ? = 'exhausted' THEN 'exhausted'
              ELSE status
            END
          WHERE id = ?`,
    args: [opts.errorMessage ?? "", cls, cls, id],
  });
}

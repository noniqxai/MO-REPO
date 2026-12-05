/**
 * طبقة التخزين — Turso (libSQL) عبر @libsql/client بأسلوب CommonJS حصرًا.
 * عميل واحد على مستوى العملية، والمخطط يُنشأ بشكل idempotent عند أول وصول في كل
 * نسخة باردة (CREATE TABLE IF NOT EXISTS فلا حاجة لأداة migrations).
 * المفاتيح من البيئة فقط: TURSO_DATABASE_URL و TURSO_AUTH_TOKEN (لا قيم مكتوبة أبدًا).
 * الملاحظة: عمود progress أُضيف إلى جدول jobs لأن تقدم المعالجة يُلزم أن يُخزَّن
 * في قاعدة البيانات (كتابة مقيّدة بمهلة 1.5 ثانية أثناء الترميز).
 */

const fs = require("fs");
const fsp = require("fs/promises");
const { once } = require("events");
const { createClient } = require("@libsql/client");
const crypto = require("crypto");

const RESULT_CHUNK_SIZE = 2 * 1024 * 1024; // 2MB لكل صف في result_chunks
const RETENTION_MS = 24 * 60 * 60 * 1000; // مدة الاحتفاظ = 24 ساعة

let client = null; // عميل واحد على مستوى العملية
let schemaPromise = null; // ضمان تنفيذ إنشاء المخطط مرة واحدة لكل عملية

function getDb() {
  if (!client) {
    const url = process.env.TURSO_DATABASE_URL;
    const token = process.env.TURSO_AUTH_TOKEN;
    if (!url || !token) {
      throw Object.assign(
        new Error("متغيرات Turso غير مضبوطة: TURSO_DATABASE_URL و TURSO_AUTH_TOKEN إلزاميان"),
        { arabic: true },
      );
    }
    client = createClient({ url, authToken: token });
  }
  return client;
}

/** إنشاء المخطط بشكل idempotent — يُنفَّذ مرة واحدة لكل نسخة */
async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const db = getDb();
      await db.batch([
        `CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  status TEXT DEFAULT 'uploading',
  mode TEXT,
  sources_json TEXT DEFAULT '[]',
  total_bytes INTEGER DEFAULT 0,
  received_bytes INTEGER DEFAULT 0,
  filename TEXT,
  progress INTEGER DEFAULT 0,
  result_size INTEGER,
  result_duration REAL,
  result_width INTEGER,
  result_height INTEGER,
  result_sha256 TEXT,
  result_expires_at INTEGER,
  error TEXT,
  created_at INTEGER,
  updated_at INTEGER
)`,
        `CREATE TABLE IF NOT EXISTS chunks (
  job_id TEXT,
  file_idx INTEGER,
  chunk_idx INTEGER,
  data BLOB,
  PRIMARY KEY(job_id, file_idx, chunk_idx)
)`,
        `CREATE TABLE IF NOT EXISTS result_chunks (
  job_id TEXT,
  idx INTEGER,
  data BLOB,
  PRIMARY KEY(job_id, idx)
)`,
      ]);
    })().catch((e) => {
      schemaPromise = null; // نسمح بمحاولة جديدة عند الفشل
      throw e;
    });
  }
  return schemaPromise;
}

/** توحيد قراءة BLOB — قد تعيد libsql Uint8Array أو ArrayBuffer أو نصًا */
function toBytes(v) {
  if (v == null) return new Uint8Array(0);
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(v)) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  if (typeof v === "string") return new Uint8Array(Buffer.from(v, "base64"));
  if (Array.isArray(v)) return new Uint8Array(v);
  return new Uint8Array(v);
}

/** تحويل Buffer إلى Uint8Array بلا نسخ إضافي (لربط BLOB في libsql) */
function toU8(buf) {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function clampProgress(n) {
  const x = Number(n) || 0;
  return Math.max(0, Math.min(100, Math.round(x)));
}

function safeParseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}

/** إنشاء مهمة جديدة بمعرّف UUID — الحالة أولية حسب النمط (روابط=queued، رفع=uploading) */
async function createJob({ mode, sources, totalBytes = 0 }) {
  await ensureSchema();
  const id = crypto.randomUUID();
  const now = Date.now();
  const status = mode === "url" ? "queued" : "uploading";
  await getDb().execute({
    sql:
      "INSERT INTO jobs (id, status, mode, sources_json, total_bytes, received_bytes, progress, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)",
    args: [
      id,
      status,
      mode,
      JSON.stringify(sources || []),
      Math.max(0, Math.round(Number(totalBytes) || 0)),
      now,
      now,
    ],
  });
  return getJob(id);
}

/** قراءة مهمة — تعيد null إن لم توجد */
async function getJob(id) {
  await ensureSchema();
  const r = await getDb().execute({ sql: "SELECT * FROM jobs WHERE id = ?", args: [id] });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return {
    id: String(row.id),
    status: String(row.status || "uploading"),
    mode: String(row.mode || "url"),
    sources: safeParseJson(row.sources_json, []),
    totalBytes: Number(row.total_bytes || 0),
    receivedBytes: Number(row.received_bytes || 0),
    filename: row.filename == null ? null : String(row.filename),
    progress: clampProgress(row.progress),
    resultSize: row.result_size == null ? null : Number(row.result_size),
    resultDuration: row.result_duration == null ? null : Number(row.result_duration),
    resultWidth: row.result_width == null ? null : Number(row.result_width),
    resultHeight: row.result_height == null ? null : Number(row.result_height),
    resultSha256: row.result_sha256 == null ? null : String(row.result_sha256),
    resultExpiresAt: row.result_expires_at == null ? null : Number(row.result_expires_at),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

// الأعمدة المسموح تحديثها (حماية من بناء SQL ديناميكي بحقول دخيلة)
const UPDATABLE = {
  status: "status",
  mode: "mode",
  sources_json: "sources_json",
  total_bytes: "total_bytes",
  received_bytes: "received_bytes",
  filename: "filename",
  progress: "progress",
  result_size: "result_size",
  result_duration: "result_duration",
  result_width: "result_width",
  result_height: "result_height",
  result_sha256: "result_sha256",
  result_expires_at: "result_expires_at",
  error: "error",
};

/** تحديث حقول مهمة مع تحديث updated_at تلقائيًا */
async function updateJob(id, fields) {
  await ensureSchema();
  const sets = [];
  const args = [];
  for (const [key, col] of Object.entries(UPDATABLE)) {
    if (Object.prototype.hasOwnProperty.call(fields, key) && fields[key] !== undefined) {
      sets.push(`${col} = ?`);
      args.push(fields[key]);
    }
  }
  sets.push("updated_at = ?");
  args.push(Date.now());
  args.push(id);
  await getDb().execute({ sql: `UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`, args });
}

/** حفظ قطعة رفع ثم إعادة حساب received_bytes من المصدر (مقاومة للتكرار والاستبدال) */
async function saveChunk(jobId, fileIdx, chunkIdx, bytes) {
  await ensureSchema();
  const db = getDb();
  await db.execute({
    sql: "INSERT OR REPLACE INTO chunks (job_id, file_idx, chunk_idx, data) VALUES (?, ?, ?, ?)",
    args: [jobId, fileIdx, chunkIdx, bytes],
  });
  await db.execute({
    sql:
      "UPDATE jobs SET received_bytes = (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM chunks WHERE job_id = ?), updated_at = ? WHERE id = ?",
    args: [jobId, Date.now(), jobId],
  });
  const r = await db.execute({
    sql: "SELECT received_bytes FROM jobs WHERE id = ?",
    args: [jobId],
  });
  return r.rows.length ? Number(r.rows[0].received_bytes || 0) : 0;
}

/** تجميع ملف مرفوع من صفوف chunks إلى ملف على القرص (مع احترام الضغط العكسي) */
async function writeChunksToFile(jobId, fileIdx, filePath) {
  await ensureSchema();
  const r = await getDb().execute({
    sql: "SELECT chunk_idx, data FROM chunks WHERE job_id = ? AND file_idx = ? ORDER BY chunk_idx",
    args: [jobId, fileIdx],
  });
  const ws = fs.createWriteStream(filePath);
  try {
    for (const row of r.rows) {
      const b = toBytes(row.data);
      if (b.length && !ws.write(Buffer.from(b))) {
        await once(ws, "drain");
      }
    }
  } finally {
    await new Promise((resolve, reject) => {
      ws.on("error", reject);
      ws.end(() => resolve());
    });
  }
  const st = await fsp.stat(filePath);
  return st.size;
}

/** حفظ النتيجة كصفوف BLOB بحجم 2MB (مع تنظيف أي صفوف قديمة أولًا) */
async function saveResultBlobs(jobId, buffer) {
  await ensureSchema();
  const db = getDb();
  await db.execute({ sql: "DELETE FROM result_chunks WHERE job_id = ?", args: [jobId] });
  for (let idx = 0, offset = 0; offset < buffer.length; idx++, offset += RESULT_CHUNK_SIZE) {
    const piece = buffer.subarray(offset, Math.min(offset + RESULT_CHUNK_SIZE, buffer.length));
    await db.execute({
      sql: "INSERT OR REPLACE INTO result_chunks (job_id, idx, data) VALUES (?, ?, ?)",
      args: [jobId, idx, toU8(piece)],
    });
  }
}

/** قراءة نطاق بايتات [start..end] شاملًا من صفوف result_chunks بترتيب idx */
async function readResultRange(jobId, start, end) {
  await ensureSchema();
  const first = Math.floor(start / RESULT_CHUNK_SIZE);
  const last = Math.floor(end / RESULT_CHUNK_SIZE);
  const r = await getDb().execute({
    sql: "SELECT idx, data FROM result_chunks WHERE job_id = ? AND idx BETWEEN ? AND ? ORDER BY idx",
    args: [jobId, first, last],
  });
  if (!r.rows.length) return new Uint8Array(0);
  const out = Buffer.alloc(end - start + 1);
  for (const row of r.rows) {
    const data = toBytes(row.data);
    const rowStart = Number(row.idx) * RESULT_CHUNK_SIZE;
    const s = Math.max(start, rowStart);
    const e = Math.min(end, rowStart + data.length - 1);
    if (e < s) continue;
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(
      out,
      s - start,
      s - rowStart,
      e - rowStart + 1,
    );
  }
  return out;
}

/** حذف صفوف نتيجة مهمة */
async function deleteResultBlobs(jobId) {
  await ensureSchema();
  await getDb().execute({ sql: "DELETE FROM result_chunks WHERE job_id = ?", args: [jobId] });
}

/** حذف مهمة + قطع الرفع + صفوف النتيجة دفعة واحدة */
async function deleteJob(id) {
  await ensureSchema();
  await getDb().batch([
    { sql: "DELETE FROM chunks WHERE job_id = ?", args: [id] },
    { sql: "DELETE FROM result_chunks WHERE job_id = ?", args: [id] },
    { sql: "DELETE FROM jobs WHERE id = ?", args: [id] },
  ]);
}

/** تنظيف دوري — المهام المنتهية (result_expires_at أو created_at أقدم من 24 ساعة) + الصفوف اليتيمة */
async function cronCleanup(now = Date.now()) {
  await ensureSchema();
  const db = getDb();
  const cutoff = now - RETENTION_MS;
  const r1 = await db.execute({
    sql:
      "DELETE FROM jobs WHERE (result_expires_at IS NOT NULL AND result_expires_at < ?) OR (created_at IS NOT NULL AND created_at < ?)",
    args: [now, cutoff],
  });
  const r2 = await db.execute({
    sql: "DELETE FROM chunks WHERE job_id NOT IN (SELECT id FROM jobs)",
    args: [],
  });
  const r3 = await db.execute({
    sql: "DELETE FROM result_chunks WHERE job_id NOT IN (SELECT id FROM jobs)",
    args: [],
  });
  return (r1.rowsAffected || 0) + (r2.rowsAffected || 0) + (r3.rowsAffected || 0);
}

module.exports = {
  RESULT_CHUNK_SIZE,
  RETENTION_MS,
  getDb,
  ensureSchema,
  createJob,
  getJob,
  updateJob,
  saveChunk,
  writeChunksToFile,
  saveResultBlobs,
  readResultRange,
  deleteResultBlobs,
  deleteJob,
  cronCleanup,
};

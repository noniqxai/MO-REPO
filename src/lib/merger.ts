import { ProviderError, MergeJobNotFoundError } from "./errors";

/**
 * عميل خدمة دمج الفيديو — Video Merger API v2 (مشروع منفصل يُنشر على Vercel).
 * العنوان من MERGER_API_BASE — بلا مفاتيح أو توثيق. المخرجات MP4 (H.264 + AAC).
 * القيود: 10 مقاطع كحد أقصى، 200MB لكل مصدر، 150MB للناتج، 600 ثانية مجموع المدد،
 * وكل الملفات تُحذف تلقائيًا بعد 24 ساعة.
 * قاعدة ذهبية 6: أي خطأ HTTP معلن من الخدمة (4xx/5xx بجسم error) = فشل نهائي فوري،
 * أما أخطاء شبكتنا نحن (timeout/fetch) = مؤقتة وتستمر بالاستعلام.
 */
export function mergerBase(): string | null {
  const b = (process.env.MERGER_API_BASE || "").trim().replace(/\/+$/, "");
  return b || null;
}

export function mergerConfigured(): boolean {
  return mergerBase() !== null;
}

async function mergerFetch(
  path: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<{ http: number; body: Record<string, unknown> | null }> {
  const base = mergerBase();
  if (!base) throw new ProviderError(500, "MERGER_API_BASE غير مضبوط");
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    // نرمي الخطأ كما هو (وليس ProviderError) ليتميّز عن أخطاء الخدمة المعلنة → مؤقت
    throw err;
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return { http: res.status, body };
}

export interface MergeStateInfo {
  status: "queued" | "processing" | "done" | "failed";
  progress: number;
  videoUrl?: string;
  downloadUrl?: string;
  error?: string;
}

/* تحليل دفاعي (قسم 7.2) */
const DONE_RE = /^(done|completed|complete|success|succeeded|finished)$/i;
const FAILED_RE = /^(error|failed|failure|cancelled|canceled)$/i;

/** progress قد يأتي كسرًا 0..1 → نضربه في 100 ونقصّه إلى 0..100 */
export function normalizeProgress(p: unknown): number {
  const n = typeof p === "number" ? p : Number(p);
  if (!isFinite(n) || n < 0) return 0;
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
}

/** رابط النتيجة: فضّل videoUrl ثم downloadUrl، وإن غابا فاضبط رابط البث المضمون */
export function resultUrlFor(base: string, jobId: string, info: MergeStateInfo): string {
  if (info.videoUrl) return info.videoUrl;
  if (info.downloadUrl) return info.downloadUrl;
  return `${base}/api/jobs/${jobId}/video`;
}

export function parseMergeStatus(body: Record<string, unknown> | null): MergeStateInfo {
  const error = body?.error ? String(body.error) : undefined;
  let st = String(body?.status ?? "").toLowerCase();
  // الجسم قد يرد فيه error بدون حقل status → نعاملها failed فورًا
  if (!st && error) st = "failed";
  const status: MergeStateInfo["status"] = DONE_RE.test(st)
    ? "done"
    : FAILED_RE.test(st)
      ? "failed"
      : st === "queued"
        ? "queued"
        : "processing";
  const videoUrl = typeof body?.videoUrl === "string" && body.videoUrl ? body.videoUrl : undefined;
  const downloadUrl =
    typeof body?.downloadUrl === "string" && body.downloadUrl ? body.downloadUrl : undefined;
  return {
    status,
    progress: normalizeProgress(body?.progress),
    videoUrl,
    downloadUrl,
    error,
  };
}

/** POST /api/jobs — إنشاء مهمة دمج */
export async function createMergeJob(urls: string[]): Promise<{ jobId: string; expiresAt?: string }> {
  const { http, body } = await mergerFetch(
    "/api/jobs",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videos: urls }),
    },
    30000,
  );
  const jobId = body?.jobId as string | undefined;
  if (http >= 400 || !jobId) {
    throw new ProviderError(
      http || 500,
      String(body?.error || `فشل إنشاء مهمة الدمج (HTTP ${http})`),
    );
  }
  return { jobId: String(jobId), expiresAt: body?.expiresAt as string | undefined };
}

/** POST /api/jobs/{id}/process — تنفيذ الدمج (blocking ~10–15 ثانية) */
export async function kickMergeProcess(jobId: string): Promise<void> {
  const { http, body } = await mergerFetch(`/api/jobs/${jobId}/process`, { method: "POST" }, 120000);
  if (http >= 400) {
    throw new ProviderError(http, String(body?.error || `فشل تنفيذ الدمج (HTTP ${http})`));
  }
}

/** GET /api/jobs/{id} — الحالة والتقدم */
export async function getMergeJob(jobId: string): Promise<MergeStateInfo> {
  const { http, body } = await mergerFetch(`/api/jobs/${jobId}`, { method: "GET" }, 20000);
  if (http === 404) throw new MergeJobNotFoundError();
  if (http >= 400) {
    throw new ProviderError(http, String(body?.error || `HTTP ${http}`));
  }
  return parseMergeStatus(body);
}

/** DELETE /api/jobs/{id} — حذف فوري (تنظيف اختياري بعد الاختبارات) */
export async function deleteMergeJob(jobId: string): Promise<void> {
  try {
    await mergerFetch(`/api/jobs/${jobId}`, { method: "DELETE" }, 15000);
  } catch {
    // التنظيف اختياري — نتجاهل الأخطاء
  }
}

/** فحص جهوزية الخدمة عبر GET /api/config بمهلة 4 ثوانٍ (يُستخدم في /api/health) */
export async function mergerHealth(): Promise<{ base: string | null; healthy: boolean }> {
  const base = mergerBase();
  if (!base) return { base: null, healthy: false };
  try {
    const res = await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(4000) });
    return { base, healthy: res.ok };
  } catch {
    return { base, healthy: false };
  }
}

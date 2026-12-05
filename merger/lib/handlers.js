/**
 * معالجات الـ API الموحّدة — تُستخدم من دوال Vercel الدلالية ومن الخادم المحلي معًا
 * حتى يبقى السلوك مطابقًا تمامًا في بيئتي النشر والتطوير. CommonJS حصرًا.
 */
const db = require("./db");
const merge = require("./merge");
const { sendJson, readJsonBody, readRawBody, absolutize } = require("./utils");

const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // الحد الأقصى لقطعة الرفع
const UPLOAD_CHUNK_CAP = UPLOAD_CHUNK_BYTES + 64 * 1024; // هامش القراءة لكشف التجاوز
const STALE_PROCESSING_MS = 10 * 60 * 1000; // معالجة معلقة أقدم من هذا تُعدّ منتهية
const MAX_SOURCES = merge.MAX_SOURCES;

/** المهام قيد المعالجة في هذه العملية (قفل ضد التنفيذ المزدوج) */
const activeJobs = new Set();

function jobNotFound(res) {
  return sendJson(res, 404, { error: "المهمة غير موجودة أو انتهت صلاحيتها" });
}

/** إرسال خطأ بحسب نوعه — رسائلنا العربية تُعرض كما هي والباقي يُكتوم تفاصيله */
function sendError(res, e) {
  const status = (e && e.status) || 500;
  const ours = !!(e && e.arabic);
  const message = ours && e.message ? e.message : "خطأ داخلي غير متوقع في الخدمة";
  console.error(`[merger] ${status} ${ours ? message : "(خطأ تقني مكتوم التفاصيل)"}`);
  const extra = e && e.closeConn ? { Connection: "close" } : undefined;
  return sendJson(res, status, { error: message }, extra);
}

/** كائن النجاح النهائي بمسارات مطلقة عبر Origin/Host */
function resultPayload(req, job) {
  const videoUrl = absolutize(req, `/api/jobs/${job.id}/video`);
  const downloadUrl = absolutize(req, `/api/jobs/${job.id}/video?download=1`);
  return {
    status: "done",
    videoUrl,
    downloadUrl,
    size: job.resultSize,
    duration: job.resultDuration,
    resolution: `${job.resultWidth}x${job.resultHeight}`,
    expiresAt: job.resultExpiresAt ? new Date(job.resultExpiresAt).toISOString() : null,
  };
}

/** حساب التقدم المعروض بحسب الحالة (عدد صحيح 0..100) */
function progressOf(job) {
  if (job.status === "done") return 100;
  if (job.status === "processing") {
    return Math.max(0, Math.min(100, Math.round(job.progress || 0)));
  }
  if (job.status === "uploading" && job.totalBytes > 0) {
    return Math.min(99, Math.round((job.receivedBytes / job.totalBytes) * 100));
  }
  return 0;
}

function statusPayload(req, job) {
  const payload = { jobId: job.id, status: job.status, progress: progressOf(job) };
  if (job.status === "done") Object.assign(payload, resultPayload(req, job));
  if (job.status === "failed") payload.error = job.error || "فشل الدمج";
  return payload;
}

/** 1) POST /api/jobs — إنشاء مهمة بوضع الروابط (videos) أو وضع الرفع (files) */
async function createJob(req, res) {
  try {
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object") {
      return sendJson(res, 400, { error: "جسم الطلب مفقود أو غير صالح" });
    }
    // وضع الروابط — روابط مباشرة لملفات فيديو
    if (Array.isArray(body.videos)) {
      const urls = body.videos;
      if (urls.length < 2) {
        return sendJson(res, 400, { error: "الدمج يحتاج مقطعين على الأقل" });
      }
      if (urls.length > MAX_SOURCES) {
        return sendJson(res, 400, { error: "أقصى عدد مقاطع للدمج هو 10" });
      }
      for (const u of urls) {
        if (typeof u !== "string" || !/^https?:\/\/.+/i.test(u.trim())) {
          return sendJson(res, 400, { error: "يجب أن يكون كل مقطع رابط http(s) صالحًا" });
        }
      }
      const job = await db.createJob({
        mode: "url",
        sources: urls.map((u) => u.trim()),
        totalBytes: 0,
      });
      return sendJson(res, 200, {
        jobId: job.id,
        status: job.status,
        statusUrl: `/api/jobs/${job.id}`,
        processUrl: `/api/jobs/${job.id}/process`,
        expiresAt: null,
      });
    }
    // وضع الرفع — ملفات تُرفع لاحقًا على قطع
    if (Array.isArray(body.files)) {
      const files = body.files;
      if (files.length < 2) {
        return sendJson(res, 400, { error: "الدمج يحتاج مقطعين على الأقل" });
      }
      if (files.length > MAX_SOURCES) {
        return sendJson(res, 400, { error: "أقصى عدد مقاطع للدمج هو 10" });
      }
      const normalized = [];
      let total = 0;
      for (const f of files) {
        if (!f || typeof f !== "object" || typeof f.filename !== "string" || !f.filename) {
          return sendJson(res, 400, { error: "يجب تحديد اسم ملف صالح لكل مقطع" });
        }
        const tb = Number(f.totalBytes || 0);
        if (!isFinite(tb) || tb < 0) {
          return sendJson(res, 400, { error: "يجب تحديد حجم صالح لكل مقطع" });
        }
        normalized.push({ filename: f.filename, totalBytes: Math.round(tb) });
        total += Math.round(tb);
      }
      const job = await db.createJob({ mode: "upload", sources: normalized, totalBytes: total });
      return sendJson(res, 200, {
        jobId: job.id,
        status: job.status,
        statusUrl: `/api/jobs/${job.id}`,
        processUrl: `/api/jobs/${job.id}/process`,
        uploadUrl: `/api/jobs/${job.id}/upload`,
        expiresAt: null,
      });
    }
    return sendJson(res, 400, { error: "يجب إرسال قائمة مقاطع (videos) أو ملفات (files)" });
  } catch (e) {
    return sendError(res, e);
  }
}

/** 4) GET /api/jobs/{id} — الحالة والتقدم وبيانات الناتج عند الجاهزية */
async function getJob(req, res) {
  try {
    const job = await db.getJob(req.query.id);
    if (!job) return jobNotFound(res);
    return sendJson(res, 200, statusPayload(req, job));
  } catch (e) {
    return sendError(res, e);
  }
}

/** 6) DELETE /api/jobs/{id} — حذف المهمة + كل قطع الرفع + صفوف النتيجة */
async function deleteJob(req, res) {
  try {
    const job = await db.getJob(req.query.id);
    if (!job) return jobNotFound(res);
    await db.deleteJob(job.id);
    return sendJson(res, 200, { ok: true });
  } catch (e) {
    return sendError(res, e);
  }
}

/** 2) POST /api/jobs/{id}/upload?file=i&chunk=j — استلام قطعة ثنائية خام (وضع الرفع فقط) */
async function uploadChunk(req, res) {
  try {
    const job = await db.getJob(req.query.id);
    if (!job) return jobNotFound(res);
    if (job.mode !== "upload") {
      return sendJson(res, 400, { error: "هذه المهمة لا تقبل رفع المقاطع المباشر" });
    }
    if (job.status === "done" || job.status === "failed") {
      return sendJson(res, 400, { error: "انتهت هذه المهمة بالفعل" });
    }
    const fileIdx = Number(req.query.file);
    const chunkIdx = Number(req.query.chunk);
    if (!Number.isInteger(fileIdx) || fileIdx < 0 || fileIdx >= job.sources.length) {
      return sendJson(res, 400, { error: "رقم الملف غير صالح" });
    }
    if (!Number.isInteger(chunkIdx) || chunkIdx < 0) {
      return sendJson(res, 400, { error: "رقم القطعة غير صالح" });
    }
    let buf;
    try {
      buf = await readRawBody(req, UPLOAD_CHUNK_CAP, "حجم القطعة يتجاوز الحد الأقصى (4MB)");
    } catch (e) {
      if (e && e.status) return sendError(res, e);
      throw e;
    }
    if (buf.length > UPLOAD_CHUNK_BYTES) {
      return sendJson(
        res,
        413,
        { error: "حجم القطعة يتجاوز الحد الأقصى (4MB)" },
        { Connection: "close" },
      );
    }
    const received = await db.saveChunk(job.id, fileIdx, chunkIdx, new Uint8Array(buf));
    return sendJson(res, 200, {
      ok: true,
      file: fileIdx,
      chunk: chunkIdx,
      receivedBytes: received,
      totalBytes: job.totalBytes,
    });
  } catch (e) {
    return sendError(res, e);
  }
}

/** 3) POST /api/jobs/{id}/process — تنفيذ متزامن حاجب مع قفل تشغيل واحد للمهمة */
async function processJob(req, res) {
  const id = req.query.id;
  let job;
  try {
    job = await db.getJob(id);
  } catch (e) {
    return sendError(res, e);
  }
  if (!job) return jobNotFound(res);
  // حالات نهائية — نعيد نتائجها كما هي (استدعاء متكرر لا يضر)
  if (job.status === "done") return sendJson(res, 200, resultPayload(req, job));
  if (job.status === "failed") return sendJson(res, 500, { error: job.error || "فشل الدمج" });
  // مهمة قيد التنفيذ في هذه العملية أو حالة حديثة من نسخة أخرى
  const stale =
    job.status === "processing" && Date.now() - (job.updatedAt || 0) > STALE_PROCESSING_MS;
  if (activeJobs.has(id) || (job.status === "processing" && !stale)) {
    return sendJson(res, 200, { status: "processing", progress: progressOf(job) });
  }
  // لا يجوز بدء المعالجة قبل اكتمال رفع جميع المقاطع (وضع الرفع)
  if (job.mode === "upload" && job.receivedBytes < job.totalBytes) {
    return sendJson(res, 400, { error: "لم يكتمل رفع المقاطع بعد" });
  }
  activeJobs.add(id);
  try {
    const result = await merge.runMergeJob(id);
    if (result.ok) {
      const fresh = await db.getJob(id);
      return sendJson(res, 200, resultPayload(req, fresh || job));
    }
    if (result.notFound) return jobNotFound(res);
    return sendJson(res, 500, { error: result.error });
  } catch (e) {
    return sendError(res, e);
  } finally {
    activeJobs.delete(id);
  }
}

/** 5) GET/HEAD /api/jobs/{id}/video?download=1 — بث الناتج MP4 مع دعم Range */
async function streamVideo(req, res) {
  try {
    const job = await db.getJob(req.query.id);
    if (!job) return jobNotFound(res);
    if (job.status !== "done" || !job.resultSize) {
      return sendJson(res, 404, { error: "النتيجة غير متوفرة أو انتهت صلاحيتها" });
    }
    const total = job.resultSize;
    const download = req.query.download === "1" || req.query.download === "true";
    const baseHeaders = {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (download) {
      baseHeaders["Content-Disposition"] = `attachment; filename="merged-${job.id}.mp4"`;
    }
    // تحليل ترويسة Range (بداية-نهاية / بداية- / لاحقة -N)
    let start = 0;
    let end = total - 1;
    let partial = false;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      if (m && (m[1] !== "" || m[2] !== "")) {
        if (m[1] === "" && m[2] !== "") {
          const n = Math.min(Number(m[2]), total);
          if (n <= 0) return sendRangeInvalid(res, total);
          start = total - n;
          end = total - 1;
          partial = true;
        } else {
          start = Number(m[1]);
          if (m[2] !== "") end = Number(m[2]);
          if (start > end || start >= total) return sendRangeInvalid(res, total);
          end = Math.min(end, total - 1);
          partial = true;
        }
      }
    }
    const length = end - start + 1;
    // HEAD — ترويسات فقط بلا قراءة البيانات
    if (req.method === "HEAD") {
      const headers = Object.assign({}, baseHeaders, { "Content-Length": length });
      if (partial) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
      res.writeHead(partial ? 206 : 200, headers);
      return res.end();
    }
    const data = await db.readResultRange(job.id, start, end);
    const body = Buffer.from(data);
    const headers = Object.assign({}, baseHeaders, { "Content-Length": body.length });
    if (partial) {
      headers["Content-Range"] = `bytes ${start}-${start + body.length - 1}/${total}`;
    }
    res.writeHead(partial ? 206 : 200, headers);
    return res.end(body);
  } catch (e) {
    return sendError(res, e);
  }
}

/** 416 — نطاق بايتات غير صالح */
function sendRangeInvalid(res, total) {
  return sendJson(
    res,
    416,
    { error: "النطاق المطلوب غير صالح" },
    { "Content-Range": `bytes */${total}` },
  );
}

/** 7) GET /api/config — بطاقة تعريف الخدمة وحدودها */
async function config(req, res) {
  return sendJson(res, 200, {
    ok: true,
    service: "video-merger",
    version: "2.0",
    maxSources: MAX_SOURCES,
    sourceMaxMB: 200,
    outputMaxMB: 150,
    maxTotalDurationSec: 600,
    retentionHours: 24,
    uploadChunkMB: 4,
    blobChunkMB: 2,
    ffmpeg: { preset: process.env.FFMPEG_PRESET || "medium" },
  });
}

/** 8) GET /api/cron — حذف المهام المنتهية والصفوف اليتيمة */
async function cron(req, res) {
  try {
    const deleted = await db.cronCleanup();
    return sendJson(res, 200, { ok: true, deleted });
  } catch (e) {
    return sendError(res, e);
  }
}

module.exports = {
  createJob,
  getJob,
  deleteJob,
  uploadChunk,
  processJob,
  streamVideo,
  config,
  cron,
};

/**
 * خط أنابيب الدمج — ffmpeg + ffprobe مع بناء filter_complex موحّد القياسات.
 * المراحل: تجميع المصادر (0→40) → فحص بـ ffprobe → فرض الحدود → دمج وترميز (40→90)
 * → تحقق من الناتج وحساب sha256 → حفظ كصفوف BLOB في قاعدة البيانات (→100).
 * القماش الموحد: أقصى أبعاد بين المدخلات مع سقف 1920×1080 وتقريب للزوجي السالب.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { Transform, Readable } = require("stream");
const { pipeline } = require("stream/promises");

const db = require("./db");

// ——— حدود الخدمة (قيم مطابقة لما تعلنه /api/config) ———
const MAX_SOURCES = 10;
const SOURCE_MAX_BYTES = 200 * 1024 * 1024; // 200MB لكل مصدر
const OUTPUT_MAX_BYTES = 150 * 1024 * 1024; // 150MB للناتج
const MAX_TOTAL_DURATION_SEC = 600; // مجموع مدد المقاطع
const RETENTION_MS = 24 * 60 * 60 * 1000; // مدة الاحتفاظ بالنتيجة

const PROGRESS_MIN_INTERVAL_MS = 1500; // مهلة كتابة التقدم في قاعدة البيانات

/** خطأ برسالة عربية جاهزة للعرض للعميل */
function arabicError(message, status) {
  return Object.assign(new Error(message), { arabic: true, status: status || 500 });
}

// ——— حل مسارات ffmpeg/ffprobe ———
let ffmpegCache = null;
let ffprobeCache = null;
const execCache = new Map(); // نتائج فحص الصلاحية التنفيذية لكل مسار

function firstExisting(paths) {
  for (const p of paths) {
    if (!p) continue;
    try {
      fs.accessSync(p, fs.constants.F_OK);
      return p;
    } catch (_) {
      /* المرشح التالي */
    }
  }
  return null;
}

function loadFfmpegStatic() {
  try {
    const m = require("ffmpeg-static");
    return typeof m === "string" ? m : m && m.path;
  } catch (_) {
    return null;
  }
}

function loadFfprobeStatic() {
  try {
    const m = require("ffprobe-static");
    return m && m.path;
  } catch (_) {
    return null;
  }
}

/** ffmpeg: متغير البيئة FFMPEG_PATH ثم ffmpeg-static ثم الاسم في PATH */
function resolveFfmpeg() {
  if (ffmpegCache) return ffmpegCache;
  const found = firstExisting([process.env.FFMPEG_PATH, loadFfmpegStatic(), "ffmpeg"]);
  ffmpegCache = found || "ffmpeg"; // الاسم المجرد → البحث في PATH عند spawn
  return ffmpegCache;
}

/** ffprobe: متغير البيئة FFPROBE_PATH ثم ffprobe-static ثم الاسم في PATH */
function resolveFfprobe() {
  if (ffprobeCache) return ffprobeCache;
  const found = firstExisting([process.env.FFPROBE_PATH, loadFfprobeStatic(), "ffprobe"]);
  ffprobeCache = found || "ffprobe";
  return ffprobeCache;
}

/** ضمان صلاحية التنفيذ — إن فشل X_OK ننسخ الملف إلى /tmp/<name>-<pid> ونمنح 755 */
function ensureExecutable(binPath) {
  if (execCache.has(binPath)) return execCache.get(binPath);
  let out = binPath;
  try {
    fs.accessSync(binPath, fs.constants.X_OK);
  } catch (_) {
    let exists = true;
    try {
      fs.accessSync(binPath, fs.constants.F_OK);
    } catch (_) {
      exists = false;
    }
    if (exists) {
      try {
        const target = path.join(os.tmpdir(), `${path.basename(binPath)}-${process.pid}`);
        fs.copyFileSync(binPath, target);
        fs.chmodSync(target, 0o755);
        out = target;
      } catch (_) {
        /* نترك المسار الأصلي ليحصل فشل واضح عند spawn */
      }
    }
  }
  execCache.set(binPath, out);
  return out;
}

/** فحص ملف وسائط عبر ffprobe — يعيد {width,height,duration,hasAudio,size} */
function probeMedia(filePath) {
  const bin = ensureExecutable(resolveFfprobe());
  let r;
  try {
    r = spawnSync(
      bin,
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 },
    );
  } catch (_) {
    throw arabicError("تعذر تحليل أحد المقاطع — تعذر تشغيل ffprobe");
  }
  if (!r || r.status !== 0 || !r.stdout) {
    throw arabicError("تعذر تحليل أحد المقاطع — قد يكون الملف تالفًا أو غير مدعوم");
  }
  let info;
  try {
    info = JSON.parse(r.stdout);
  } catch (_) {
    throw arabicError("تعذر تحليل أحد المقاطع — مخرجات ffprobe غير صالحة");
  }
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const v = streams.find((s) => s.codec_type === "video") || null;
  const a = streams.find((s) => s.codec_type === "audio") || null;
  let duration = 0;
  try {
    duration = parseFloat((info.format && info.format.duration) || (v && v.duration) || "0") || 0;
  } catch (_) {
    duration = 0;
  }
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch (_) {
    size = 0;
  }
  return {
    width: v ? Number(v.width) || 0 : 0,
    height: v ? Number(v.height) || 0 : 0,
    duration,
    hasAudio: !!a,
    size,
  };
}

/** تقريب للأسفل إلى أقرب عدد زوجي (متطلب x264/yuv420p) */
function evenDown(n) {
  const x = Math.max(0, Math.floor(Number(n) || 0));
  return x - (x % 2);
}

/**
 * بناء filter_complex — قماش موحّد W×H لكل مقطع، صوت 44.1kHz ستيريو،
 * والمقاطع بلا صوت تُعوَّض بمصدر anullsrc صامت يُقتطع بمدة المقطع نفسه.
 */
function buildMergePlan(probes, W, H) {
  const parts = [];
  const extraArgs = [];
  let lavfiIndex = probes.length; // فهارس مدخلات lavfi الإضافية بعد مدخلات الملفات
  probes.forEach((pr, i) => {
    parts.push(
      `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
    if (pr.hasAudio) {
      parts.push(`[${i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    } else {
      extraArgs.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");
      const dur = pr.duration > 0 ? pr.duration.toFixed(3) : "0";
      parts.push(
        `[${lavfiIndex}:a]atrim=0:${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`,
      );
      lavfiIndex += 1;
    }
  });
  const pairs = probes.map((_, i) => `[v${i}][a${i}]`).join("");
  parts.push(`${pairs}concat=n=${probes.length}:v=1:a=1[vout][aout]`);
  return { filterComplex: parts.join(";"), extraArgs };
}

/** استخراج آخر أسطر stderr المفيدة لبناء رسالة الخطأ العربية */
function extractErrorTail(lines) {
  const noise = /^(frame|fps|bitrate|total_size|out_time|speed|dup|drop|size=|lsize=|progress=)/i;
  const parts = lines
    .join("")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !noise.test(s));
  const tail = parts.slice(-4).join(" | ");
  return (tail || "خطأ غير معروف من ffmpeg").slice(0, 500);
}

/** تشغيل ffmpeg مع قراءة التقدم من stdout (out_time_us) ومراقبة stderr */
function runFfmpeg(bin, args, totalDuration, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stderrLines = [];
    let stdoutBuf = "";
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line) || /^out_time_ms=(\d+)/.exec(line);
        if (m && totalDuration > 0 && typeof onProgress === "function") {
          const sec = Number(m[1]) / 1e6;
          onProgress(Math.max(0, Math.min(1, sec / totalDuration)));
        }
      }
    });
    child.stderr.on("data", (d) => {
      stderrLines.push(d.toString("utf8"));
      if (stderrLines.length > 80) stderrLines.shift();
    });
    child.on("error", (e) =>
      reject(arabicError(`تعذر تشغيل ffmpeg: ${e && e.message ? e.message : "خطأ غير معروف"}`)),
    );
    child.on("close", (code) => {
      if (code === 0) return resolve();
      reject(arabicError(`فشل ترميز الفيديو: ${extractErrorTail(stderrLines)}`));
    });
  });
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function sha256File(p) {
  return sha256Buffer(await fsp.readFile(p));
}

/**
 * دمج ملفات موجودة على القرص إلى ملف واحد — النواة المشتركة بين تشغيل المهمة
 * الكاملة واختبارات القرص الصلب المباشرة. onProgress يُستدعى بكسر 0..1 يمثل
 * تقدم مرحلة الترميز فقط.
 */
async function mergeFilesOnDisk(inputPaths, outPath, { onProgress, preset } = {}) {
  if (!Array.isArray(inputPaths) || inputPaths.length < 2) {
    throw arabicError("الدمج يحتاج مقطعين على الأقل", 400);
  }
  if (inputPaths.length > MAX_SOURCES) {
    throw arabicError("أقصى عدد مقاطع للدمج هو 10", 400);
  }
  const probes = [];
  let totalDuration = 0;
  for (const p of inputPaths) {
    const pr = probeMedia(p);
    probes.push(pr);
    totalDuration += pr.duration;
  }
  if (totalDuration <= 0) throw arabicError("تعذر تحديد مدة المقاطع");
  if (totalDuration > MAX_TOTAL_DURATION_SEC) {
    throw arabicError("مجموع مدة المقاطع يتجاوز الحد المسموح (600 ثانية)", 400);
  }
  // لوحة القماش: أقصى أبعاد بين المدخلات مع سقف 1920×1080 وزوجية صحيحة
  const W = evenDown(Math.min(Math.max(...probes.map((p) => p.width)), 1920));
  const H = evenDown(Math.min(Math.max(...probes.map((p) => p.height)), 1080));
  if (W <= 0 || H <= 0) throw arabicError("تعذر تحديد أبعاد المقاطع");
  const plan = buildMergePlan(probes, W, H);
  const presetName = preset || process.env.FFMPEG_PRESET || "medium";
  const bin = ensureExecutable(resolveFfmpeg());
  const args = ["-y"];
  for (const p of inputPaths) args.push("-i", p);
  args.push(
    ...plan.extraArgs,
    "-filter_complex",
    plan.filterComplex,
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    presetName,
    "-crf",
    "18",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "44100",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    outPath,
  );
  await runFfmpeg(bin, args, totalDuration, onProgress);
  let st;
  try {
    st = await fsp.stat(outPath);
  } catch (_) {
    throw arabicError("لم يتم إنشاء ملف الناتج");
  }
  if (!st.size) throw arabicError("ملف الناتج فارغ");
  // فحص الناتج الفعلي لاستخلاص المدة والأبعاد الحقيقية
  const out = probeMedia(outPath);
  return {
    size: st.size,
    width: out.width || W,
    height: out.height || H,
    duration: out.duration || totalDuration,
    hasAudio: out.hasAudio,
  };
}

/** تحميل مصدر URL إلى ملف على القرص مع سقف حجم صارم أثناء التدفق وإلغاء فوري */
async function downloadToFile(url, dest) {
  if (typeof url !== "string" || !/^https?:\/\/.+/i.test(url)) {
    throw arabicError("يجب أن يكون كل مقطع رابط http(s) صالحًا", 400);
  }
  const ac = new AbortController();
  let res;
  try {
    res = await fetch(url, { signal: ac.signal, redirect: "follow" });
  } catch (_) {
    throw arabicError("تعذر تحميل أحد المصادر — تعذر الوصول إلى الرابط");
  }
  try {
    if (!res.ok) throw arabicError(`تعذر تحميل أحد المصادر (HTTP ${res.status})`);
    const ct = String(res.headers.get("content-type") || "")
      .toLowerCase()
      .split(";")[0]
      .trim();
    // تحقق متساهل: نرفض الصفحات/الردود النصية فقط ونقبل الباقي
    if (ct && /^(text\/html|application\/json|text\/plain)/.test(ct)) {
      throw arabicError("المصدر لا يبدو ملف فيديو صالحًا");
    }
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared && declared > SOURCE_MAX_BYTES) {
      throw arabicError("أحد المقاطع يتجاوز الحد المسموح (200MB)", 413);
    }
    let received = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > SOURCE_MAX_BYTES) {
          ac.abort(); // إلغاء التدفق فورًا عند تجاوز السقف
          cb(arabicError("أحد المقاطع يتجاوز الحد المسموح (200MB)", 413));
          return;
        }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(dest));
  } catch (e) {
    ac.abort();
    await fsp.rm(dest, { force: true }).catch(() => {});
    if (e && e.arabic) throw e;
    throw arabicError("تعذر تحميل أحد المصادر — تعذر قراءة بيانات الفيديو");
  }
}

/** مرحلة تجميع المصادر — تنزيل الروابط أو تجميع القطع المرفوعة إلى ملفات محلية */
async function gatherSources(job, tmpDir, onProgress) {
  const sources = Array.isArray(job.sources) ? job.sources : [];
  if (sources.length < 2) throw arabicError("الدمج يحتاج مقطعين على الأقل", 400);
  if (sources.length > MAX_SOURCES) throw arabicError("أقصى عدد مقاطع للدمج هو 10", 400);
  const paths = [];
  for (let i = 0; i < sources.length; i++) {
    const dest = path.join(tmpDir, `in${i}.mp4`);
    const src = sources[i];
    if (job.mode === "upload") {
      await db.writeChunksToFile(job.id, i, dest);
    } else {
      const url = typeof src === "string" ? src : src && src.url;
      await downloadToFile(url, dest);
    }
    const st = await fsp.stat(dest);
    if (st.size > SOURCE_MAX_BYTES) {
      throw arabicError("أحد المقاطع يتجاوز الحد المسموح (200MB)", 413);
    }
    if (typeof onProgress === "function") {
      onProgress(Math.round(((i + 1) / sources.length) * 38));
    }
    paths.push(dest);
  }
  if (typeof onProgress === "function") onProgress(40, true);
  return paths;
}

// كتابة التقدم مقيّدة بمهلة (≥1.5 ثانية بين كتابتين) لتفادي ضغط قاعدة البيانات
const lastProgressWrite = new Map();

async function writeProgress(jobId, value, force = false) {
  const now = Date.now();
  const last = lastProgressWrite.get(jobId) || 0;
  if (!force && now - last < PROGRESS_MIN_INTERVAL_MS) return;
  lastProgressWrite.set(jobId, now);
  try {
    await db.updateJob(jobId, { progress: Math.max(0, Math.min(100, Math.round(value))) });
  } catch (_) {
    /* كتابة التقدم ليست حرجة — لا نوقف العملية بسببها */
  }
}

/**
 * تنفيذ المهمة كاملة — تجميع → فحص → دمج → تحقق → حفظ في قاعدة البيانات.
 * تعيد {ok:true,...} أو {ok:false,error} وتترك الحالة النهائية في السجل.
 * تنظيف مجلد /tmp مؤكد في كل الحالات.
 */
async function runMergeJob(jobId) {
  const tmpDir = path.join(os.tmpdir(), `merger-${jobId}`);
  try {
    const job = await db.getJob(jobId);
    if (!job) return { ok: false, notFound: true, error: "المهمة غير موجودة أو انتهت صلاحيتها" };
    await db.updateJob(jobId, { status: "processing", progress: 2, error: null });
    await fsp.mkdir(tmpDir, { recursive: true });
    // المرحلة 1: تجميع المصادر (0 → 40)
    const inputs = await gatherSources(job, tmpDir, (p, force) => writeProgress(jobId, p, force));
    const outPath = path.join(tmpDir, "out.mp4");
    // المرحلة 2: الدمج والترميز (40 → 90)
    const merged = await mergeFilesOnDisk(inputs, outPath, {
      onProgress: (frac) => writeProgress(jobId, 40 + frac * 50),
    });
    await writeProgress(jobId, 92, true);
    // المرحلة 3: تحقق وحفظ (92 → 100)
    if (merged.size > OUTPUT_MAX_BYTES) {
      throw arabicError("حجم الملف الناتج يتجاوز الحد المسموح (150MB)", 413);
    }
    const buf = await fsp.readFile(outPath);
    const sha = sha256Buffer(buf);
    await db.saveResultBlobs(jobId, buf);
    const expiresAt = Date.now() + RETENTION_MS;
    await db.updateJob(jobId, {
      status: "done",
      progress: 100,
      result_size: buf.length,
      result_duration: merged.duration,
      result_width: merged.width,
      result_height: merged.height,
      result_sha256: sha,
      result_expires_at: expiresAt,
      filename: `merged-${jobId}.mp4`,
      error: null,
    });
    lastProgressWrite.delete(jobId);
    return {
      ok: true,
      size: buf.length,
      duration: merged.duration,
      width: merged.width,
      height: merged.height,
      hasAudio: merged.hasAudio,
      sha256: sha,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  } catch (e) {
    const message = e && e.arabic && e.message ? e.message : "فشل الدمج لسبب غير معروف";
    try {
      await db.updateJob(jobId, { status: "failed", error: message });
    } catch (_) {
      /* الحالة النهائية للفشل أفضل ما يمكن */
    }
    lastProgressWrite.delete(jobId);
    return { ok: false, error: message };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  MAX_SOURCES,
  SOURCE_MAX_BYTES,
  OUTPUT_MAX_BYTES,
  MAX_TOTAL_DURATION_SEC,
  RETENTION_MS,
  resolveFfmpeg,
  resolveFfprobe,
  ensureExecutable,
  probeMedia,
  buildMergePlan,
  sha256Buffer,
  sha256File,
  mergeFilesOnDisk,
  runMergeJob,
};

/**
 * اختبار e2e كامل عبر الخادم المحلي — يتطلب متغيرات Turso.
 * التشغيل (من مجلد merger بعد تحميل البيئة):
 *   set -a; . ../.env.local; set +a; node scripts/test-e2e.js
 * الخطوات: تشغيل server.js على المنفذ 3099 → إنشاء مهمة رفع → رفع كل القطع
 * → تنفيذ الدمج → فحص البث بالمدى → فحص 404/400 → حذف المهمة → تنظيف الملفات.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
  console.error(
    "خطأ: اختبار e2e يتطلب متغيري البيئة TURSO_DATABASE_URL و TURSO_AUTH_TOKEN — حمّلهما أولًا مثل: set -a; . ../.env.local; set +a",
  );
  process.exit(1);
}

const PORT = 3099;
const BASE = `http://127.0.0.1:${PORT}`;
const CHUNK_SIZE = 4 * 1024 * 1024;
let failures = 0;

function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name}${extra ? " — " + extra : ""}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 15000)) {
    try {
      const r = await fetch(`${BASE}/api/config`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch (_) {
      /* الخادم لم يجهز بعد */
    }
    await sleep(300);
  }
  return false;
}

function ffmpegBin() {
  const merge = require("../lib/merge");
  return merge.ensureExecutable(merge.resolveFfmpeg());
}

function generateClip(args, outPath) {
  const r = spawnSync(ffmpegBin(), ["-y", ...args, outPath], { stdio: "ignore", timeout: 120000 });
  if (r.status !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`فشل توليد المقطع التجريبي (${outPath})`);
  }
}

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "merger-e2e-"));
  const serverPath = path.join(__dirname, "..", "server.js");
  const child = spawn(process.execPath, [serverPath], {
    env: Object.assign({}, process.env, { PORT: String(PORT) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLogs = "";
  child.stdout.on("data", (d) => (serverLogs += d.toString()));
  child.stderr.on("data", (d) => (serverLogs += d.toString()));
  let exitCode = null;
  child.on("exit", (c) => (exitCode = c));

  try {
    const ready = await waitReady(15000);
    check("الخادم جاهز (GET /api/config = 200)", ready);
    if (!ready) throw new Error(`الخادم لم يصبح جاهزًا — سجل الخادم: ${serverLogs.slice(-600)}`);

    // توليد المقطعين التجريبيين (قياسات مختلفة، الأول بصوت والثاني صامت)
    const in0 = path.join(dir, "clip-a.mp4");
    const in1 = path.join(dir, "clip-b.mp4");
    generateClip(
      [
        "-f", "lavfi", "-i", "testsrc2=size=640x360:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-shortest", "-pix_fmt", "yuv420p",
      ],
      in0,
    );
    generateClip(
      ["-f", "lavfi", "-i", "testsrc2=size=1280x720:duration=3", "-pix_fmt", "yuv420p"],
      in1,
    );
    const st0 = await fsp.stat(in0);
    const st1 = await fsp.stat(in1);

    // (1) إنشاء مهمة رفع للملفين
    const createRes = await fetch(`${BASE}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: [
          { filename: "clip-a.mp4", totalBytes: st0.size },
          { filename: "clip-b.mp4", totalBytes: st1.size },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    const created = await createRes.json().catch(() => null);
    check(
      "إنشاء مهمة الرفع (200 + jobId + uploadUrl + status uploading)",
      createRes.ok && created && created.jobId && created.uploadUrl && created.status === "uploading",
      JSON.stringify(created || {}).slice(0, 200),
    );
    const jobId = created.jobId;

    // (1) رفع كل قطع الملفين (قطع 4MB)
    let uploadOk = true;
    let uploadErr = "";
    for (const pair of [
      [0, in0],
      [1, in1],
    ]) {
      const buf = await fsp.readFile(pair[1]);
      const chunks = Math.max(1, Math.ceil(buf.length / CHUNK_SIZE));
      for (let j = 0; j < chunks; j++) {
        const piece = buf.subarray(j * CHUNK_SIZE, Math.min((j + 1) * CHUNK_SIZE, buf.length));
        const r = await fetch(
          `${BASE}/api/jobs/${jobId}/upload?file=${pair[0]}&chunk=${j}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: piece,
            signal: AbortSignal.timeout(30000),
          },
        );
        if (!r.ok) {
          uploadOk = false;
          uploadErr = `قطعة ${j} للملف ${pair[0]} → HTTP ${r.status}`;
        }
      }
    }
    check("رفع جميع القطع بنجاح", uploadOk, uploadErr);

    // (1) تنفيذ الدمج (متزامن حاجب)
    const procRes = await fetch(`${BASE}/api/jobs/${jobId}/process`, {
      method: "POST",
      signal: AbortSignal.timeout(180000),
    });
    const procBody = await procRes.json().catch(() => null);
    check(
      "تنفيذ الدمج (200 + status done)",
      procRes.ok && procBody && procBody.status === "done",
      JSON.stringify(procBody || {}).slice(0, 300),
    );
    check("دقة الناتج 1280x720", !!(procBody && procBody.resolution === "1280x720"),
      procBody && procBody.resolution);
    check(
      "downloadUrl يحمل ?download=1",
      !!(procBody && typeof procBody.downloadUrl === "string" && procBody.downloadUrl.includes("download=1")),
    );
    check("videoUrl مطلق (http…)", !!(procBody && /^https?:\/\//.test(String(procBody.videoUrl || ""))),
      procBody && procBody.videoUrl);

    // (2) طلب المدى bytes=0-1023 → 206 + Content-Range + 1024 بايت بالضبط
    const vres = await fetch(`${BASE}/api/jobs/${jobId}/video`, {
      headers: { Range: "bytes=0-1023" },
      signal: AbortSignal.timeout(30000),
    });
    const vbuf = Buffer.from(await vres.arrayBuffer());
    check(
      "بث المدى → 206 + Content-Range",
      vres.status === 206 && String(vres.headers.get("content-range") || "").startsWith("bytes 0-1023/"),
      `status=${vres.status} cr=${vres.headers.get("content-range")}`,
    );
    check("طول المدى = 1024 بايت بالضبط", vbuf.length === 1024, `فعلي ${vbuf.length}`);
    check("Accept-Ranges: bytes", vres.headers.get("accept-ranges") === "bytes");
    check("Content-Type: video/mp4", String(vres.headers.get("content-type") || "").startsWith("video/mp4"));

    // (2-ب) بث كامل بلا Range → 200
    const fres = await fetch(`${BASE}/api/jobs/${jobId}/video`, { signal: AbortSignal.timeout(60000) });
    const fbuf = Buffer.from(await fres.arrayBuffer());
    check("بث كامل بلا Range → 200", fres.status === 200, `status=${fres.status}`);
    check("حجم البث الكامل = حجم الناتج",
      procBody && fbuf.length === procBody.size, `${fbuf.length} مقابل ${procBody && procBody.size}`);

    // (3) مهمة غير موجودة → 404 + رسالة عربية
    const nf = await fetch(`${BASE}/api/jobs/nonexistent-id`, { signal: AbortSignal.timeout(20000) });
    const nfBody = await nf.json().catch(() => null);
    check(
      "مهمة غير موجودة → 404 + خطأ عربي",
      nf.status === 404 && nfBody && typeof nfBody.error === "string" && nfBody.error.length > 0,
      JSON.stringify(nfBody || {}),
    );

    // (4) مقطع واحد فقط → 400 + رسالة عربية
    const one = await fetch(`${BASE}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videos: ["https://example.com/x.mp4"] }),
      signal: AbortSignal.timeout(20000),
    });
    const oneBody = await one.json().catch(() => null);
    check(
      "مقطع واحد → 400 + رسالة عربية",
      one.status === 400 && oneBody && /مقطعين/.test(String(oneBody.error || "")),
      JSON.stringify(oneBody || {}),
    );

    // (5) جسم JSON تالف → 400
    const bad = await fetch(`${BASE}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{هذا ليس JSON",
      signal: AbortSignal.timeout(20000),
    });
    const badBody = await bad.json().catch(() => null);
    check("JSON تالف → 400 JSON", bad.status === 400 && badBody && typeof badBody.error === "string",
      `status=${bad.status}`);

    // (6) حذف المهمة ثم التحقق من اختفائها
    const del = await fetch(`${BASE}/api/jobs/${jobId}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(30000),
    });
    const delBody = await del.json().catch(() => null);
    check("حذف المهمة → 200 {ok:true}", del.status === 200 && delBody && delBody.ok === true,
      JSON.stringify(delBody || {}));
    const after = await fetch(`${BASE}/api/jobs/${jobId}`, { signal: AbortSignal.timeout(20000) });
    check("بعد الحذف → 404", after.status === 404, `status=${after.status}`);

    if (exitCode !== null) {
      failures += 1;
      console.log(`FAIL: الخادم انتهى مبكرًا برمز ${exitCode}`);
    }
  } catch (e) {
    failures += 1;
    console.log(`FAIL: استثناء غير متوقع — ${e && e.message}`);
    if (serverLogs) console.log(`سجل الخادم (آخر 600 حرف): ${serverLogs.slice(-600)}`);
  } finally {
    child.kill("SIGTERM");
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  if (failures) {
    console.log(`\nفشل ${failures} من الفحوص ❌`);
    process.exit(1);
  }
  console.log("\nكل اختبارات e2e نجحت ✅");
}

main().catch((e) => {
  console.error(`FAIL: استثناء غير متوقع — ${e && e.message}`);
  process.exit(1);
});

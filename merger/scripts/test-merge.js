/**
 * اختبار خط أنابيب الدمج محليًا — الجزء الأساسي لا يحتاج أي متغيرات بيئة.
 * يولّد مقطعين تجريبيين بقياسات مختلفة (أحدهما بصوت والآخر صامت) عبر ffmpeg المحلي،
 * ثم يدمجهما عبر mergeFilesOnDisk ويتحقق من القماش والمدة والصوت وsha256.
 * عند توفر TURSO_DATABASE_URL و TURSO_AUTH_TOKEN يُضاف اختبار تخزين النتيجة (صفوف 2MB)
 * وقراءتها بالكامل عبر النطاقات ثم حذفها. عند غيابهما يُطبع SKIP لهذا الجزء فقط.
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const merge = require("../lib/merge");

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

/** توليد مقطع تجريبي عبر ffmpeg المحلي */
function generateClip(args, outPath) {
  const bin = merge.ensureExecutable(merge.resolveFfmpeg());
  const r = spawnSync(bin, ["-y", ...args, outPath], { stdio: "ignore", timeout: 120000 });
  if (r.status !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`فشل توليد المقطع التجريبي (${outPath}) — رمز الخروج ${r.status}`);
  }
}

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "merger-test-"));
  try {
    const in0 = path.join(dir, "in0.mp4");
    const in1 = path.join(dir, "in1.mp4");
    const out = path.join(dir, "out.mp4");

    // مقطع 640x360 بمدة ثانيتين مع صوت 440Hz
    generateClip(
      [
        "-f", "lavfi", "-i", "testsrc2=size=640x360:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-shortest", "-pix_fmt", "yuv420p",
      ],
      in0,
    );
    // مقطع 1280x720 بمدة 3 ثوانٍ بلا أي مسار صوت (صامت)
    generateClip(
      ["-f", "lavfi", "-i", "testsrc2=size=1280x720:duration=3", "-pix_fmt", "yuv420p"],
      in1,
    );
    console.log(`تم توليد المقاطع التجريبية في: ${dir}`);

    const progressCalls = [];
    const merged = await merge.mergeFilesOnDisk([in0, in1], out, {
      onProgress: (f) => progressCalls.push(f),
    });

    // ——— فحوص الناتج ———
    const info = merge.probeMedia(out);
    check("قماش الإخراج = 1280x720", info.width === 1280 && info.height === 720,
      `فعلي ${info.width}x${info.height}`);
    check("المدة ≈ 5 ثوانٍ (±0.6)", Math.abs(info.duration - 5) <= 0.6,
      `فعلي ${info.duration.toFixed(2)}s`);
    check("الإخراج يحتوي مسار صوت (مسار صمت للصامت)", info.hasAudio === true);
    const sha = await merge.sha256File(out);
    check("sha256 بصيغة 64-hex صالحة", /^[a-f0-9]{64}$/.test(sha), sha.slice(0, 20));
    check("استدعاءات onProgress ضمن [0..1]",
      progressCalls.length > 0 && progressCalls.every((p) => p >= 0 && p <= 1),
      `عدد الاستدعاءات ${progressCalls.length}`);
    check("حجم الناتج أكبر من صفر", merged.size > 0, `${merged.size} بايت`);

    // ——— اختبار تخزين Turso (اختياري حسب توفر البيئة) ———
    if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
      try {
        const db = require("../lib/db");
        const testId = `test-${crypto.randomUUID()}`;
        const buf = await fsp.readFile(out);
        await db.saveResultBlobs(testId, buf);
        // قراءة كاملة عبر نطاقات 1MB ثم مقارنة sha256
        const pieces = [];
        for (let start = 0; start < buf.length; start += 1024 * 1024) {
          const end = Math.min(start + 1024 * 1024, buf.length) - 1;
          pieces.push(Buffer.from(await db.readResultRange(testId, start, end)));
        }
        const reassembled = Buffer.concat(pieces);
        const sha2 = crypto.createHash("sha256").update(reassembled).digest("hex");
        check("تساوي sha256 بعد حفظ/قراءة التخزين (صفوف 2MB)", sha2 === sha,
          `الأول ${sha.slice(0, 12)}… والثاني ${sha2.slice(0, 12)}…`);
        // قراءة أول 1024 بايت كمجال صغير
        const head = await db.readResultRange(testId, 0, 1023);
        check("قراءة نطاق 1024 بايت صحيحة",
          head.length === 1024 &&
            Buffer.compare(Buffer.from(head), buf.subarray(0, 1024)) === 0,
          `الطول ${head.length}`);
        // حذف الصفوف والتحقق من فراغها
        await db.deleteResultBlobs(testId);
        const after = await db.readResultRange(testId, 0, 0);
        check("حذف صفوف النتيجة من التخزين", after.length === 0, `الطول ${after.length}`);
      } catch (e) {
        failures += 1;
        console.log(`FAIL: اختبار تخزين Turso — ${e && e.message}`);
      }
    } else {
      console.log("SKIP: اختبار تخزين Turso (المتغيران TURSO_DATABASE_URL / TURSO_AUTH_TOKEN غير موجودين)");
    }

    if (failures) {
      console.log(`\nفشل ${failures} من الفحوص ❌`);
      process.exit(1);
    }
    console.log("\nكل الفحوص نجحت ✅");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => {
  console.error(`FAIL: استثناء غير متوقع — ${e && e.message}`);
  process.exit(1);
});

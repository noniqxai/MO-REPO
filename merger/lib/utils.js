/**
 * أدوات مشتركة للطلبات والاستجابات — تحليل الأجسام مع حدود حجم صارمة، إرسال JSON،
 * وبناء الروابط المطلقة من ترويسات الطلب (Origin/Host). CommonJS حصرًا.
 */

const MAX_JSON_BYTES = 1024 * 1024; // حد جسم JSON = 1MB

/** إرسال استجابة JSON بطول ثابت وترميز عربي سليم */
function sendJson(res, status, obj, extraHeaders) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  const headers = Object.assign(
    { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length },
    extraHeaders || {},
  );
  res.writeHead(status, headers);
  res.end(buf);
}

/** قراءة جسم الطلب كتدفق بايتات مع سقف صارم — التجاوز يرمي خطأ بحالة 413 */
function readStream(req, capBytes, overMessage) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > capBytes) {
        settle(() => {
          try {
            req.pause(); // نوقف التدفق قبل إرسال الرد
          } catch (_) {}
          const err = new Error(overMessage);
          err.status = 413;
          err.closeConn = true; // الجسم ما زال قيد الإرسال → نغلق الاتصال بعد الرد
          err.arabic = true;
          reject(err);
        });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(() => resolve(Buffer.concat(chunks))));
    req.on("error", (err) => settle(() => reject(err)));
    req.on("close", () => {
      if (!settled) {
        settled = true;
        reject(Object.assign(new Error("انقطع الاتصال أثناء استلام البيانات"), { arabic: true }));
      }
    });
  });
}

/** تحليل جسم JSON مع حد 1MB — JSON تالف → خطأ 400 برسالة عربية */
async function readJsonBody(req) {
  const buf = await readStream(req, MAX_JSON_BYTES, "حجم جسم الطلب يتجاوز الحد المسموح (1MB)");
  if (!buf.length) return null;
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (_) {
    throw Object.assign(new Error("جسم الطلب ليس JSON صالحًا"), { status: 400, arabic: true });
  }
}

/** قراءة جسم ثنائي خام (قطع الرفع) مع سقف — التجاوز → 413 برسالة عربية */
async function readRawBody(req, capBytes, overMessage) {
  return readStream(req, capBytes, overMessage);
}

/** تحويل رابط نسبي إلى مطلق عبر Origin أو Host من ترويسات الطلب */
function absolutize(req, p) {
  if (!p) return p;
  if (/^https?:\/\//i.test(p)) return p;
  const origin = req.headers && req.headers.origin;
  if (origin && /^https?:\/\//i.test(origin)) {
    return origin.replace(/\/+$/, "") + p;
  }
  const host = (req.headers && (req.headers["x-forwarded-host"] || req.headers.host)) || "";
  if (!host) return p;
  const protoRaw = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoRaw === "string" && protoRaw.trim() ? protoRaw.split(",")[0].trim() : "http";
  return `${proto}://${host}${p}`;
}

module.exports = { sendJson, readJsonBody, readRawBody, readStream, absolutize, MAX_JSON_BYTES };

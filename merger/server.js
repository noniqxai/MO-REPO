/**
 * خادم تطوير محلي بسيط (بلا أي اعتمادات) — يوجّه نفس مسارات دوال Vercel الدلالية
 * إلى lib/handlers الموحّدة، ويقدم واجهة الويب من public/index.html.
 * التشغيل: node server.js — المنفذ من PORT أو 3005 افتراضيًا.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const handlers = require("./lib/handlers");
const { sendJson } = require("./lib/utils");

const PORT = Number(process.env.PORT || 3005);
const INDEX_HTML = path.join(__dirname, "public", "index.html");

const server = http.createServer(async (req, res) => {
  try {
    // بناء req.query بنفس شكل Vercel (id + معاملات الاستعلام)
    const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    req.query = Object.fromEntries(u.searchParams.entries());
    const pathname = u.pathname;
    let m;

    // واجهة الويب
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = await fs.promises.readFile(INDEX_HTML);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
      });
      return res.end(html);
    }

    // مسارات الـ API — مطابقة لدوال Vercel الدلالية
    if (pathname === "/api/config" && req.method === "GET") return handlers.config(req, res);
    if (pathname === "/api/cron" && req.method === "GET") return handlers.cron(req, res);
    if (pathname === "/api/jobs" && req.method === "POST") return handlers.createJob(req, res);

    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)$/))) {
      req.query.id = decodeURIComponent(m[1]);
      if (req.method === "GET") return handlers.getJob(req, res);
      if (req.method === "DELETE") return handlers.deleteJob(req, res);
      return sendJson(res, 405, { error: "الطريقة غير مدعومة" });
    }

    if ((m = pathname.match(/^\/api\/jobs\/([^/]+)\/(upload|process|video)$/))) {
      req.query.id = decodeURIComponent(m[1]);
      const action = m[2];
      if (action === "upload" && req.method === "POST") return handlers.uploadChunk(req, res);
      if (action === "process" && req.method === "POST") return handlers.processJob(req, res);
      if (action === "video" && (req.method === "GET" || req.method === "HEAD")) {
        return handlers.streamVideo(req, res);
      }
      return sendJson(res, 405, { error: "الطريقة غير مدعومة" });
    }

    return sendJson(res, 404, { error: "المسار غير موجود" });
  } catch (e) {
    console.error("[server] خطأ غير متوقع:", e && e.message);
    return sendJson(res, 500, { error: "خطأ داخلي غير متوقع في الخدمة" });
  }
});

server.listen(PORT, () => {
  console.log(`خدمة دمج الفيديو تعمل الآن على: http://localhost:${PORT}`);
});

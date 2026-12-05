# MCP Media Generator

خادم **MCP** لتوليد الوسائط بالذكاء الاصطناعي يجمع ثلاث قدرات في أداة واحدة:

1. **توليد صور** من وصف نصي — الموديل: `gpt-image-2-6/flare-text-to-image`
2. **توليد فيديو** — الموديل: `bytedance/seedance-2-fast`
3. **دمج عدة مقاطع فيديو** في مقطع واحد بالترتيب المطلوب (عبر خدمة Video Merger API v2 المنفصلة)

تطبيق **Next.js واحد** فيه:

- **خادم MCP** على المسار `/mcp` (نقل Streamable HTTP من SDK الرسمي — بلا JSON-RPC يدوي) يعرض **5 أدوات** يستدعيها أي عميل: ChatGPT Connectors / Claude Desktop / Cursor / Windsurf / Cline / GPT Agents SDK.
- **واجهة ويب عربية RTL** لإدارة مفاتيح API، ومتابعة المهام حية، وعرض إعدادات الربط جاهزة للنسخ.

## القواعد الجوهرية المنفَّذة

- **روابط فقط**: لا يُنزَّل أي ملف وسائط على السيرفر إطلاقًا — تُخزَّن روابط النتائج في Turso فقط.
- **ترتيب تسلسلي صارم للمفاتيح**: `ORDER BY created_at ASC, id ASC` — أول مفتاح أُضيف يُجرَّب أولًا ثم التالي ثم التالي (ليس round-robin).
- **تبديل فوري صامت**: عند أي خطأ (مفتاح باطل 401/403، رصيد نافد 402، حد استخدام 429، خطأ شبكة) تُستأنف **نفس المهمة بنفس `task_id`** على المفتاح التالي، ونموذج الذكاء الاصطناعي **لا يرى أخطاء المفاتيح أو الرصيد أبدًا**.
- **المفتاح المستنزف يبقى في القاعدة** بحالة `exhausted` ولا يُستبعد — يُجرَّب أولًا في كل مهمة جديدة، وإن نجح (بعد شحن الرصيد) يعود تلقائيًا إلى `active`. الاستثناء الوحيد: التعطيل اليدوي (`disabled`) من الواجهة.
- **لا توقف أبدًا**: مهمة فشل إنشاؤها على كل المفاتيح تبقى `processing` برسالة داخلية «بانتظار توفر مفتاح صالح…» وتُعاد محاولتها تلقائيًا مع كل `get_task` (بتهدئة ~45 ثانية).
- **إخفاء المفاتيح إلزامي**: كل الاستجابات تعيد `maskKey` (أول 7 أحرف + نقاط + آخر 4) — لا يُعاد المفتاح الكامل في أي مسار أو سجل.

## الأدوات الخمس على /mcp

| الأداة | الوظيفة |
|---|---|
| `generate_image` | توليد صورة — يعيد الرابط فورًا إذا اكتملت خلال نافذة الانتظار وإلا `task_id` |
| `generate_video` | توليد فيديو — يعيد `task_id` غالبًا ويُتابَع بـ `get_task` |
| `merge_videos` | دمج 2–10 مقاطع عبر `urls` (روابط مباشرة) أو `task_ids` (مهام فيديو مكتملة، بالترتيب) |
| `get_task` | تتبع أي مهمة — يحدّث حيًا من المزود/خدمة الدمج ثم يرد بصياغة عربية |
| `list_media` | أحدث الوسائط المخزنة بروابطها (بدون إعادة توليد) |

أثناء نافذة الانتظار يُبثّ **تقدم حي** (progress notifications كل ~3 ثوانٍ) عندما يزوّد العميل الطلب بـ `_meta.progressToken`.

الردود كلها بالعربية: مكتملة ← `✅ تم توليد الصورة/الفيديو بنجاح` + الرابط، جارية ← `⏳ المهمة قيد المعالجة — task_id: …`، فاشلة ← `❌ فشلت المهمة: <السبب>`. مهمة الدمج المكتملة تُنبّه حرفيًا: «⚠️ ملف الدمج يُحذف من خدمة الدمج بعد ~24 ساعة — شاهده/نزّله سريعًا.»

## التصنيف الموحد للأخطاء (`classifyProviderError`)

| الفئة | الشرط | الإجراء |
|---|---|---|
| `disabled` | 401/403 أو `invalid api key / unauthorized / forbidden` | تعطيل تلقائي للمفتاح ← التالي |
| `exhausted` | 402 أو `insufficient / quota / balance / credit` (تُفحص **قبل** 400) | تعليم `exhausted` (يبقى في القاعدة) ← التالي |
| `provider` | `model not found / unsupported model` مع 400/404/422 | التالي |
| `params` | 400/422 (معطيات) | **توقف فورًا** — التبديل لن يحلها |
| `temporary` | 429، 5xx، شبكة، timeout | التالي الآن |

> ملاحظة مقاسة فعليًا: kie.ai يعيد أحيانًا **HTTP 200 مع كود الخطأ داخل الجسم** (`{"code":401,...}`) — التصنيف يستخدم كود الجسم أولًا.

## البنية

```
src/
├── app/
│   ├── mcp/route.ts              # خادم MCP (WebStandardStreamableHTTPServerTransport — وضع عديم الحالة)
│   ├── api/health/route.ts       # فحص الجهوزية (Turso + الموديلات + خدمة الدمج)
│   ├── api/keys/route.ts         # GET القائمة المقنّعة / POST إضافة برفض التكرار
│   ├── api/keys/[id]/route.ts    # PATCH تعطيل/تنشيط / DELETE حذف
│   ├── api/tasks/route.ts        # إحصائيات + أحدث المهام للوحة
│   ├── page.tsx                  # لوحة الإدارة
│   └── _components/              # Dashboard / KeyManager / TasksPanel / ConnectCard
└── lib/
    ├── turso.ts                  # العميل + ensureSchema + عمليات المهام والمفاتيح
    ├── keys.ts                   # getKeyPool بالترتيب التسلسلي الصارم
    ├── errors.ts                 # ProviderError + classifyProviderError + maskKey
    ├── models.ts                 # سجل الموديلات + توحيد aliases (نقاط/شرطات)
    ├── providers/kie.ts          # Jobs API الموحد لـ kie.ai
    ├── providers/cometapi.ts     # بوابة متوافقة مع OpenAI (صور متزامنة + فيديو بمهام)
    ├── merger.ts                 # عميل Video Merger API v2 (تحليل دفاعي)
    ├── orchestrator.ts           # runGeneration / runMerge / refreshTask بالتبديل التسلسلي
    └── mcp-tools.ts              # الأدوات الخمس + SERVER_INSTRUCTIONS + الردود العربية
```

## سجل الموديلات

| canonical | النوع | المزودون |
|---|---|---|
| `gpt-image-2-6/flare-text-to-image` | image | kie + cometapi |
| `bytedance/seedance-2-fast` | video | kie + cometapi |

الصيغ البديلة بالنقاط مقبولة وتُوحَّد (`gpt-image-2.6/...`, `bytedance/seedance-2.0-fast`)، وأسماء الإرسال لكل مزود قابلة للتجاوز بمتغيرات البيئة: `KIE_IMAGE_MODEL` / `KIE_VIDEO_MODEL` / `COMETAPI_IMAGE_MODEL` / `COMETAPI_VIDEO_MODEL`.

> ملاحظة ميدانية: نموذج الفيديو على kie لا يقبل `auto` كنسبة أبعاد — السيرفر يحذف الحقل تلقائيًا عند `auto`.

## التشغيل محليًا

```bash
npm install
cp .env.example .env.local        # ثم املأ القيم الحقيقية
npm run dev                       # http://localhost:3000
```

### متغيرات البيئة

| المتغير | إلزامي | الوصف |
|---|---|---|
| `TURSO_DATABASE_URL` | نعم | رابط قاعدة Turso (`libsql://...`) |
| `TURSO_AUTH_TOKEN` | نعم | توكن Turso بصلاحيات كتابة |
| `MERGER_API_BASE` | لا | عنوان خدمة دمج الفيديو المنشورة — بدونها تعمل بقية الميزات ويعيد الدمج رسالة عربية واضحة |
| `MCP_ACCESS_TOKEN` | لا | إن ضُبط يُطلب `Authorization: Bearer <token>` على `/mcp` وتظهر الصيغة الصحيحة في لوحة الربط |
| `MCP_MAX_WAIT` | لا | أقصى نافذة انتظار داخل النداء الواحد بالثواني (الافتراضي 50 — حماية حدود مدة دوال Vercel؛ ارفعه على Pro) |
| `KIE_IMAGE_MODEL` … | لا | تجاوز أسماء الموديلات لكل مزود |

## إعداد قاعدة Turso (مجانية)

```bash
# تثبيت CLI ثم:
turso db create <name>
turso db show <name> --url        # ← TURSO_DATABASE_URL
turso db tokens create <name>     # ← TURSO_AUTH_TOKEN
```

المخطط يُنشأ تلقائيًا عند أول وصول (`CREATE TABLE IF NOT EXISTS`) — لا حاجة لأداة migrations.

## الربط مع عملاء MCP

**ChatGPT** (Settings → Connectors → Create → Custom MCP server — ضع الرابط في «Server URL»):

```json
{ "mcpServers": { "media-generator": { "url": "<origin>/mcp" } } }
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{ "mcpServers": { "media-generator": { "type": "http", "url": "<origin>/mcp" } } }
```

**Cursor / Windsurf / Cline** (`mcp.json`): نفس صيغة ChatGPT.

مع `MCP_ACCESS_TOKEN` أضف لكل خادم: `"headers": { "Authorization": "Bearer <token>" }`.

الوضع عديم الحالة (stateless): لا جلسات محفوظة بين الطلبات — كل POST مستقل، ومناسب تمامًا لبيئة serverless. أي ترويسة `mcp-session-id` يرسلها العميل تُقبل وتُتجاهل بهدوء.

## اختبار سريع

```bash
bash scripts/smoke.sh http://localhost:3000
# أو يدويًا:
curl -sN -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}'
```

ثم `tools/list` ثم `tools/call` لأي أداة بنفس الطريقة (بلا ترويسة جلسة).

## النشر على Vercel

1. ارفع المستودع إلى GitHub (ملفات `.env*` مستثناة من Git منذ اليوم الأول).
2. في [vercel.com](https://vercel.com): **Add New → Project** ثم اختر المستودع (يُكتشف Next.js تلقائيًا).
3. **Settings → Environment Variables**: أضف `TURSO_DATABASE_URL` و `TURSO_AUTH_TOKEN` (واختياريًا `MERGER_API_BASE` و `MCP_ACCESS_TOKEN` و `MCP_MAX_WAIT`).
4. **Deploy** — كل الاتصالات عبر HTTP (libSQL) فلا ملفات محلية مطلوبة، ومسار `/mcp` يدعم البث.
5. **مشروع خدمة الدمج**: كرّر العملية لنفس المستودع مع **Root Directory = `merger`** وFramework = Other + متغيري Turso، وبعد نشره ضَع دومينه في `MERGER_API_BASE` للمشروع الرئيسي ثم **Redeploy**.

الملف `vercel.json` يضبط `maxDuration: 60` لمسار `/mcp` (الحد الأقصى للخطة المجانية)؛ على Pro ارفعه إلى 300 مع `MCP_MAX_WAIT=300`.

## خدمة دمج الفيديو (المجلد `merger/`)

أداة `merge_videos` جاهزة كليًا في الكود وكل قواعدها مطبقة (رفض أقل من 2 وأكثر من 10 برسائل عربية، حل `task_ids` بالترتيب، فشل حتمي فوري لأخطاء الخدمة المعلنة، 404 بعد 24 ساعة، بث التقدم كل 3 ثوانٍ، وقفل `processInFlight` لمنع تزامن process مع get_task).

الخدمة نفسها **مشروع مستقل موجود فعليًا في هذا المستودع** تحت `merger/` — Node.js CommonJS خالص (بدون Next.js): دوال Vercel Serverless + `ffmpeg-static`/`ffprobe-static` + تخزين Blobs في Turso (صفوف 2MB) + واجهة ويب عربية داكنة للرفع والدمج يدويًا.

**نقاط الخدمة (Video Merger API v2):** `POST /api/jobs` (روابط أو ملفات مرفوعة) ← `POST /api/jobs/{id}/upload` (أجزاء ≤4MB) ← `POST /api/jobs/{id}/process` (تنفيذ متزامن) ← `GET /api/jobs/{id}` (الحالة والتقدم) ← `GET /api/jobs/{id}/video` (بث MP4 مع دعم Range/206) ← `DELETE /api/jobs/{id}` ← `GET /api/config` ← `GET /api/cron` (تنظيف يومي بعد 24 ساعة).

**القيود:** 10 مقاطع كحد أقصى، 200MB لكل مصدر، 150MB للناتج، 600 ثانية مجموع المدد، حذف تلقائي بعد 24 ساعة. الترميز: H.264 (CRF 18) + AAC 192k + `+faststart`، قماش موحّد حتى 1920×1080 بمعدل 30fps مع تعويض صوتي صامت للمقاطع بلا صوت.

**الاختبارات:** `node scripts/test-merge.js` (توليد مقطعين بأبعاد مختلفة → دمج → التحقق من القماش والمدة والصوت وsha256) و`node scripts/test-e2e.js` (كامل السيناريو عبر HTTP: رفع أجزاء، Range 206، 404، JSON تالف، حذف).

**النشر:** مشروع ثانٍ على Vercel من **نفس المستودع** مع **Root Directory = `merger`** وFramework = Other، ومتغيري Turso نفسهما — ثم ضَع عنوانها في `MERGER_API_BASE` للمشروع الرئيسي. التفاصيل الكاملة في `merger/README.md`.

## الأمان

- `.env*` في `.gitignore` منذ أول commit — لا أسرار في الكود أو Git إطلاقًا.
- المفاتيح تُخزَّن في قاعدة البيانات ولا تُطبع كاملة في أي رد أو سجل (تنظيف تلقائي للرسائل بأثر `maskKey`).
- إذا سبق لك مشاركة توكن (Turso/GitHub/kie) في أي محادثة، الأفضل تدويره من لوحة كل خدمة.
- ملاحظة: مسارات إدارة المفاتيح في الواجهة غير محمية بتسجيل دخول (حسب المواصفة) — لا تشارك رابط النشر علنًا، أو فعّل حماية Vercel Authentication على الواجهة.

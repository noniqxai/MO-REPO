/**
 * خطأ مزود موحّد — يُصنَّف لاحقًا بـ classifyProviderError حسب جدول 4.2.
 * status: حالة HTTP أو كود الخطأ داخل جسم الاستجابة (بعض المزودين يعيدون HTTP 200 مع كود خطأ داخلي).
 */
export class ProviderError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** مهمة دمج غير موجودة لدى خدمة الدمج (حُذفت أو انتهت صلاحيتها بعد 24 ساعة) — فشل حتمي */
export class MergeJobNotFoundError extends Error {
  constructor() {
    super("merge job not found (404)");
    this.name = "MergeJobNotFoundError";
  }
}

export type ErrorClass = "disabled" | "exhausted" | "provider" | "params" | "temporary";

/* أنماط رسائل نفاد الرصيد — تُفحص أولًا لأن بعض المزودين يرسلونها بحالة 400 */
const EXHAUSTED_RE =
  /(insufficient|quota|balance|credit|out of credits|exhausted|arrearage|充值|余额不足|欠费)/i;
/* أنماط المفتاح المرفوض */
const DISABLED_RE =
  /(invalid api key|api key invalid|incorrect api key|invalid.{0,20}key|unauthorized|forbidden|authentication|无效的令牌|令牌无效)/i;
/* أنماط الموديل غير المدعوم */
const PROVIDER_MODEL_RE =
  /(model not found|unsupported model|model does not exist|unknown model|no available channel|无可用渠道|模型不存在|not a valid model)/i;

/**
 * التصنيف الموحد لأخطاء المزودين (جدول 4.2):
 * - exhausted: 402 أو رسالة نفاد رصيد (قبل فحص 400!)
 * - disabled:  401/403 أو رسالة مفتاح غير صالح → تعطيل تلقائي
 * - provider:  الموديل غير مدعوم لدى هذا المزود (400/404/422)
 * - params:    400/422 معطيات الطلب → توقف فورًا (تبديل المفاتيح لا يحلها)
 * - temporary: 429، 5xx، انقطاع شبكة، timeout → انتقل للمفتاح التالي
 */
export function classifyProviderError(
  status: number | undefined,
  rawMessage: string,
): ErrorClass {
  const msg = String(rawMessage || "");
  if (status === 402 || EXHAUSTED_RE.test(msg)) return "exhausted";
  if (status === 401 || status === 403 || DISABLED_RE.test(msg)) return "disabled";
  if ((status === 400 || status === 404 || status === 422) && PROVIDER_MODEL_RE.test(msg))
    return "provider";
  if (status === 400 || status === 422) return "params";
  return "temporary";
}

/** تصنيف أي خطأ (ProviderError أو خطأ شبكة) إلى فئة جدول 4.2 */
export function classify(err: unknown): ErrorClass {
  if (err instanceof ProviderError) return classifyProviderError(err.status, err.message);
  // أخطاء fetch/timeout/الشبكة كلها مؤقتة
  return "temporary";
}

/** نص الخطأ مع إخفاء قيمة المفتاح إن ظهرت داخل الرسالة (إخفاء المفاتيح إلزامي في السجلات أيضًا) */
export function sanitizeErrorText(err: unknown, apiKey?: string): string {
  let text = err instanceof Error ? err.message : String(err ?? "");
  if (apiKey && text.includes(apiKey)) {
    text = text.split(apiKey).join(maskKey(apiKey));
  }
  return text.slice(0, 500);
}

/** إخفاء المفتاح: أول 7 أحرف + نقاط + آخر 4 (للمفاتيح القصيرة: أول 3 + نقاط) */
export function maskKey(key: string): string {
  const s = String(key ?? "");
  if (s.length > 14) return `${s.slice(0, 7)}••••••••${s.slice(-4)}`;
  if (s.length > 0) return `${s.slice(0, 3)}••••`;
  return "";
}

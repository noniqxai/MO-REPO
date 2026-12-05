import { ProviderError, type CheckResult, type ProviderAdapter } from "./types";

/**
 * مزود CometAPI (المزود الثاني) — بوابة متوافقة مع OpenAI:
 * - الصور: متزامنة عبر POST /v1/images/generations تعيد الرابط فورًا.
 * - الفيديو: مهام غير متزامنة بنمط OpenAI Videos (POST /v1/videos ثم GET /v1/videos/{id}).
 * الحقول المرسلة هي المعروفة من توثيق بوابة CometAPI المتوافقة مع OpenAI؛ أي اختلاف
 * مستقبلي يُعالَج بأمان عبر التصنيف (provider/temporary → الانتقال للمفتاح/المزود التالي)
 * بدل الانهيار. لم يُختبر هذا المزود ميدانيًا لعدم توفر مفتاح — آمن للإضافة لاحقًا.
 */
const BASE = "https://api.cometapi.com";

async function cometFetch(
  path: string,
  init: RequestInit | undefined,
  apiKey: string,
  timeoutMs: number,
): Promise<{ http: number; body: Record<string, unknown> | null }> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ProviderError(0, `cometapi network: ${err instanceof Error ? err.message : String(err)}`);
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return { http: res.status, body };
}

function cometErrMsg(body: Record<string, unknown> | null, http: number, apiKey: string): string {
  const errObj = body?.error as { message?: string } | string | undefined;
  const raw =
    (errObj && typeof errObj === "object" ? errObj.message : undefined) ??
    (typeof body?.error === "string" ? body.error : undefined) ??
    (body?.message as string | undefined) ??
    `cometapi HTTP ${http}`;
  return String(raw).replace(new RegExp(apiKey, "g"), "***").slice(0, 400);
}

/** التقاط روابط النتائج من الحقول الشائعة دون اختراع شكل جديد */
function sniffUrls(body: Record<string, unknown> | null, apiKey: string): string[] {
  const out: string[] = [];
  const push = (u: unknown) => {
    if (typeof u === "string" && /^https?:\/\//i.test(u) && !u.includes(apiKey)) out.push(u);
  };
  push(body?.url);
  push(body?.video_url);
  push(body?.videoUrl);
  if (Array.isArray(body?.data)) for (const d of body.data as Record<string, unknown>[]) push(d?.url);
  if (Array.isArray(body?.output)) for (const o of body.output as unknown[]) push(o);
  return out;
}

/** خريطة aspect_ratio → أقرب مقاس متوافق مع نقطة الصور المتوافقة مع OpenAI */
function aspectRatioToSize(ratio: unknown): string | undefined {
  const r = String(ratio ?? "auto");
  if (r === "auto") return "auto";
  const landscape = ["16:9", "3:2", "2:1", "21:9", "3:1", "4:3", "5:4"];
  const portrait = ["9:16", "2:3", "1:2", "9:21", "1:3", "3:4", "4:5"];
  if (r === "1:1") return "1024x1024";
  if (landscape.includes(r)) return "1536x1024";
  if (portrait.includes(r)) return "1024x1536";
  return undefined;
}

export const cometAdapter: ProviderAdapter = {
  async createImageSync(apiKey, providerModel, input) {
    const size = aspectRatioToSize(input.aspect_ratio);
    const payload: Record<string, unknown> = { model: providerModel, prompt: input.prompt, n: 1 };
    if (size && size !== "auto") payload.size = size;
    const { http, body } = await cometFetch(
      "/v1/images/generations",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      apiKey,
      120000,
    );
    if (http >= 400) throw new ProviderError(http, cometErrMsg(body, http, apiKey));
    const urls = sniffUrls(body, apiKey);
    if (!urls.length) {
      // b64_json فقط → لا نخزّن وسائط ضخمة في القاعدة (قاعدة ذهبية: روابط فقط) → نرمي للانتقال للمزود التالي
      throw new ProviderError(500, "cometapi: الاستجابة بلا روابط (b64_json غير صالح للتخزين كرابط)");
    }
    return { urls };
  },

  async createTask(apiKey, providerModel, input) {
    const payload: Record<string, unknown> = { model: providerModel, prompt: input.prompt };
    if (input.duration !== undefined) payload.seconds = String(input.duration);
    if (typeof input.image_url === "string" && input.image_url) payload.input_reference = input.image_url;
    const { http, body } = await cometFetch(
      "/v1/videos",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      apiKey,
      60000,
    );
    if (http >= 400) throw new ProviderError(http, cometErrMsg(body, http, apiKey));
    const id = (body?.id ?? (body?.data as Record<string, unknown> | undefined)?.id ?? body?.taskId) as string | undefined;
    if (!id) throw new ProviderError(http || 500, "cometapi: لم يُعَد معرّف المهمة");
    return { providerTaskId: String(id) };
  },

  async checkTask(apiKey, providerTaskId): Promise<CheckResult> {
    const { http, body } = await cometFetch(
      `/v1/videos/${encodeURIComponent(providerTaskId)}`,
      undefined,
      apiKey,
      30000,
    );
    if (http >= 400) throw new ProviderError(http, cometErrMsg(body, http, apiKey));
    const st = String(body?.status ?? "").toLowerCase();
    const urls = sniffUrls(body, apiKey);
    if (["completed", "succeeded", "success", "done"].includes(st) && urls.length) {
      return { status: "completed", urls };
    }
    if (["failed", "error", "cancelled", "canceled"].includes(st)) {
      return { status: "failed", error: cometErrMsg(body, http, apiKey) || "cometapi: فشل التوليد" };
    }
    return { status: "processing", progress: st === "in_progress" ? 50 : 15 };
  },
};



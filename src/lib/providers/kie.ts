import { ProviderError, type CheckResult, type ProviderAdapter } from "./types";

/**
 * مزود kie.ai — Jobs API الموحد (المزود الأساسي):
 *   POST /api/v1/jobs/createTask  → {"code":200,"data":{"taskId":"..."}}
 *   GET  /api/v1/jobs/recordInfo  → {"code":200,"data":{"state","resultJson","failMsg"}}
 * ملاحظة مقاسة فعليًا: kie يعيد HTTP 200 أحيانًا مع كود الخطأ داخل الجسم
 * (مثال: {"code":401,"msg":"Unauthorized – ..."}) — لذلك نستخدم كود الجسم أولًا عند التصنيف.
 * resultJson نص JSON داخل JSON يحتاج JSON.parse ثانيًا لاستخراج resultUrls.
 */
const BASE = "https://api.kie.ai/api/v1/jobs";

interface KieResponse {
  http: number;
  code?: number;
  msg?: string;
  data?: unknown;
}

async function kieFetch(
  path: string,
  init: RequestInit | undefined,
  apiKey: string,
  timeoutMs: number,
): Promise<KieResponse> {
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
    // انقطاع شبكة/timeout → مؤقت (تصنيف temporary)
    throw new ProviderError(0, `kie network: ${err instanceof Error ? err.message : String(err)}`);
  }
  let body: { code?: number; msg?: string; data?: unknown } | null = null;
  try {
    body = (await res.json()) as { code?: number; msg?: string; data?: unknown };
  } catch {
    body = null;
  }
  return { http: res.status, code: body?.code, msg: body?.msg, data: body?.data };
}

function throwKie(r: KieResponse, apiKey: string): never {
  // كود الجسم له الأولوية (kie قد يرسل HTTP 200 مع خطأ داخلي) — والرسالة تُنظَّف من المفتاح
  const status = typeof r.code === "number" ? r.code : r.http;
  const msg = (r.msg || `kie HTTP ${r.http}`).replace(new RegExp(apiKey, "g"), "***");
  throw new ProviderError(status, msg);
}

/** استخراج روابط النتائج دفاعيًا من أشكال متعددة محتملة دون اختراع حقول */
function extractKieUrls(data: Record<string, unknown> | undefined, apiKey: string): string[] {
  const clean = (u: unknown) =>
    typeof u === "string" && u.startsWith("http") ? u.replace(new RegExp(apiKey, "g"), "***") : null;
  try {
    const out: string[] = [];
    const push = (list: unknown) => {
      if (Array.isArray(list)) {
        for (const u of list) {
          const s = clean(typeof u === "string" ? u : (u as { url?: string })?.url);
          if (s) out.push(s);
        }
      }
    };
    if (typeof data?.resultJson === "string") push(JSON.parse(data.resultJson)?.resultUrls);
    else if (typeof data?.resultJson === "object" && data.resultJson)
      push((data.resultJson as { resultUrls?: unknown }).resultUrls);
    if (!out.length) push(data?.resultUrls);
    if (!out.length && typeof data?.result === "string") {
      try {
        push(JSON.parse(data.result)?.resultUrls);
      } catch {
        push(data.result);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export const kieAdapter: ProviderAdapter = {
  async createTask(apiKey, providerModel, input) {
    const r = await kieFetch(
      "/createTask",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: providerModel, input }),
      },
      apiKey,
      45000,
    );
    if (r.code !== 200) throwKie(r, apiKey);
    const d = (r.data ?? {}) as Record<string, unknown>;
    const taskId = d.taskId ?? (d as { task_id?: string }).task_id;
    if (!taskId) throw new ProviderError(r.http, "kie: لم يُعَد taskId في الاستجابة");
    return { providerTaskId: String(taskId) };
  },

  async checkTask(apiKey, providerTaskId): Promise<CheckResult> {
    const r = await kieFetch(
      `/recordInfo?taskId=${encodeURIComponent(providerTaskId)}`,
      undefined,
      apiKey,
      25000,
    );
    if (r.code !== 200) throwKie(r, apiKey);
    const d = (r.data ?? {}) as Record<string, unknown>;
    const state = String(d.state ?? d.status ?? "").toLowerCase();
    const urls = extractKieUrls(d, apiKey);

    if (state === "success") {
      if (!urls.length) return { status: "failed", error: "kie: اكتمل التوليد دون روابط نتائج" };
      return { status: "completed", urls };
    }
    if (state === "fail" || state === "failed") {
      const failMsg = String(d.failMsg ?? d.fail_msg ?? d.failCode ?? "kie: فشل التوليد لدى المزود")
        .replace(new RegExp(apiKey, "g"), "***")
        .slice(0, 400);
      return { status: "failed", error: failMsg };
    }
    // waiting | queuing | generating → تقدم تقديري
    const progress = state === "generating" ? 55 : state === "queuing" ? 20 : state === "waiting" ? 8 : 10;
    return { status: "processing", progress };
  },
};

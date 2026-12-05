import { randomUUID } from "node:crypto";
import {
  ensureSchema,
  insertTask,
  getTask,
  updateTask,
  appendTaskAttempt,
  getApiKeyById,
  type TaskRow,
  type AttemptEntry,
} from "./turso";
import { getKeyPool } from "./keys";
import { bumpApiKey } from "./turso";
import { getModel, type ModelDef, type ProviderId } from "./models";
import { ProviderError, MergeJobNotFoundError, classify, sanitizeErrorText } from "./errors";
import { kieAdapter } from "./providers/kie";
import { cometAdapter } from "./providers/cometapi";
import type { ProviderAdapter } from "./providers/types";
import {
  mergerConfigured,
  mergerBase,
  createMergeJob,
  kickMergeProcess,
  getMergeJob,
  resultUrlFor,
} from "./merger";

/**
 * منسق التوليد — قلب المشروع:
 * 1) التبديل التسلسلي الصارم على المفاتيح حسب ترتيب الإضافة.
 * 2) «لا توقف أبدًا»: أي فشل مفتاح/رصيد → استئناف نفس المهمة بنفس task_id على المفتاح التالي.
 * 3) فشل الإنشاء على كل المفاتيح → المهمة تبقى processing «بانتظار توفر مفتاح صالح…» وتُعاد
 *    المحاولة مع كل get_task بعد تهدئة ~45 ثانية.
 * 4) أخطاء خدمة الدمج المعلنة (HTTP 4xx/5xx) = فشل حتمي فوري؛ أخطاء شبكتنا = مؤقتة.
 */
const ADAPTERS: Record<ProviderId, ProviderAdapter> = { kie: kieAdapter, cometapi: cometAdapter };

/* رسائل فشل في منتصف المهمة ترتبط بالمفتاح/الرصيد (قسم 4.3.2) → تبديل صامت وليس فشلًا */
const KEY_FAIL_RE =
  /(insufficient|balance|credit|quota|402|401|unauthorized|forbidden|exhausted|invalid.{0,14}key|充值|余额)/i;

const POLL_INTERVAL_MS = 3000;
const KEY_RETRY_COOLDOWN_MS = 45_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clampPct = (n: unknown): number => {
  const x = typeof n === "number" ? n : Number(n);
  if (!isFinite(x) || x < 0) return 0;
  return Math.min(100, Math.round(x));
};

/** أقصى نافذة انتظار داخل نداء واحد — حماية حدود مدة دوال Vercel (الافتراضي 50 ثانية) */
function maxWaitSeconds(): number {
  const n = Number(process.env.MCP_MAX_WAIT || 50);
  return isFinite(n) && n > 0 ? Math.min(240, Math.floor(n)) : 50;
}

export interface ProgressCb {
  (percent: number, message: string): Promise<void> | void;
}

export type Outcome =
  | { kind: "completed"; taskId: string; urls: string[] }
  | { kind: "processing"; taskId: string }
  | { kind: "failed"; taskId: string; reason: string }
  | { kind: "no_keys"; message: string }
  | { kind: "config_error"; message: string };

async function recordAttempt(taskId: string, entry: Omit<AttemptEntry, "at">): Promise<void> {
  await appendTaskAttempt(taskId, { ...entry, at: new Date().toISOString() });
}

async function completeTask(
  taskId: string,
  who: { provider?: string | null; providerTaskId?: string | null; keyId?: string | null },
  urls: string[],
): Promise<void> {
  await updateTask(taskId, {
    status: "completed",
    progress: 100,
    result_urls_json: JSON.stringify(urls),
    error_message: null,
    ...who,
  });
}

async function failTask(taskId: string, reason: string): Promise<void> {
  await updateTask(taskId, { status: "failed", error_message: reason });
}

export function parseAttempts(json: string): AttemptEntry[] {
  try {
    const parsed = JSON.parse(json || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function firstUrl(t: TaskRow): string | null {
  try {
    const arr = JSON.parse(t.result_urls_json || "[]");
    return Array.isArray(arr) && typeof arr[0] === "string" ? arr[0] : null;
  } catch {
    return null;
  }
}

/* ═══════════════════ التوليد (صور / فيديو) ═══════════════════ */

export async function runGeneration(opts: {
  type: "image" | "video";
  modelRaw: string;
  input: Record<string, unknown>;
  waitSeconds: number;
  onProgress?: ProgressCb;
}): Promise<Outcome> {
  const def = getModel(opts.modelRaw);
  if (!def || def.type !== opts.type) {
    return {
      kind: "failed",
      taskId: "",
      reason: `موديل غير معروف لهذه الأداة: ${opts.modelRaw}`,
    };
  }

  const pool = await getKeyPool(def.providers);
  if (!pool.length) {
    return {
      kind: "no_keys",
      message: `❌ لا توجد مفاتيح نشطة لخدمة ${def.canonical}. أضف مفتاحًا واحدًا على الأقل من واجهة الإدارة، ثم أعد المحاولة.`,
    };
  }

  const taskId = randomUUID();
  const prompt = typeof opts.input.prompt === "string" ? opts.input.prompt : "";
  // نسجّل المهمة في Turso قبل أي نداء خارجي — حتى لو انقطع الاتصال تبقى قابلة للتتبع
  await insertTask({
    id: taskId,
    model: def.canonical,
    type: def.type,
    prompt,
    params_json: JSON.stringify(opts.input),
    status: "processing",
    progress: 0,
  });

  const waitCap = Math.min(Math.max(0, Math.floor(opts.waitSeconds)), maxWaitSeconds());
  const deadline = Date.now() + waitCap * 1000;

  let idx = 0;
  let sawKeyOrTempFailure = false;
  let sawProviderClassFailure = false;

  /* حلقة المرشحين — الترتيب التسلسلي الصارم حسب ترتيب الإضافة */
  while (idx < pool.length) {
    const key = pool[idx];
    const adapter = ADAPTERS[key.provider as ProviderId];
    const providerModel = def.providerModel[key.provider as ProviderId] || def.canonical;
    if (!adapter) {
      idx++;
      continue;
    }
    const errText = (e: unknown) => sanitizeErrorText(e, key.api_key);

    /* ── 1) محاولة الإنشاء على هذا المفتاح ── */
    let providerTaskId: string | null = null;
    try {
      if (def.type === "image" && adapter.createImageSync) {
        // صور متزامنة (CometAPI تعيد النتيجة فورًا)
        const { urls } = await adapter.createImageSync(key.api_key, providerModel, opts.input);
        await completeTask(taskId, { provider: key.provider, keyId: key.id }, urls);
        await recordAttempt(taskId, { provider: key.provider, keyId: key.id, keyLabel: key.label, ok: true });
        await bumpApiKey(key.id, { ok: true });
        return { kind: "completed", taskId, urls };
      }
      const created = await adapter.createTask(key.api_key, providerModel, opts.input);
      providerTaskId = created.providerTaskId;
      await updateTask(taskId, {
        provider: key.provider,
        provider_task_id: providerTaskId,
        key_id: key.id,
        status: "processing",
      });
      await recordAttempt(taskId, { provider: key.provider, keyId: key.id, keyLabel: key.label, ok: true });
      await bumpApiKey(key.id, { ok: true });
    } catch (err) {
      const cls = classify(err);
      const msg = errText(err);
      await recordAttempt(taskId, {
        provider: key.provider,
        keyId: key.id,
        keyLabel: key.label,
        ok: false,
        errorClass: cls,
        error: msg,
      });
      // عدّادات وحالة المفتاح تُحدَّث دائمًا مع كل محاولة (نجاح أو فشل)
      await bumpApiKey(key.id, { ok: false, errorClass: cls, errorMessage: msg });
      if (cls === "params") {
        // خطأ معطيات → توقف فورًا، تبديل المفاتيح لن يحل خطأ المعطيات
        const reason = `خطأ في معطيات الطلب (${key.provider}): ${msg}`;
        await failTask(taskId, reason);
        return { kind: "failed", taskId, reason };
      }
      if (cls === "provider") sawProviderClassFailure = true;
      else sawKeyOrTempFailure = true;
      // disabled/exhausted/provider/temporary → انتقل للمرشح التالي
      idx++;
      continue;
    }

    /* ── 2) نافذة الانتظار مع بث التقدم وتبديل المفاتيح عند الحاجة ── */
    const window_ = await waitWindow({
      taskId,
      def,
      adapter,
      key,
      providerTaskId,
      deadline,
      onProgress: opts.onProgress,
      nextIdx: idx + 1,
      sawKeyOrTempFailureRef: () => sawKeyOrTempFailure,
      markKeyOrTemp: () => {
        sawKeyOrTempFailure = true;
      },
    });
    if (window_.outcome) return window_.outcome;
    if (window_.resumeIdx !== null && window_.resumeIdx !== undefined) {
      // استئناف نفس المهمة بنفس task_id على المفتاح التالي (تبديل صامت)
      idx = window_.resumeIdx;
      continue;
    }
    // انتهت النافذة والنتيجة لم تظهر → يعيدها processing والعميل يتابع بـ get_task
    return { kind: "processing", taskId };
  }

  /* ── 3) فشل الإنشاء على كل المفاتيح ── */
  if (sawProviderClassFailure && !sawKeyOrTempFailure) {
    // كل الأخطاء «الموديل غير مدعوم» → لا مفتاح مستقبلي سيحلها، فنرد فشلًا واضحًا
    // بدل تعليق المهمة أبديًا (قرار موثق — لا يخالف قاعدة «لا توقف» الخاصة بأخطاء المفتاح/الرصيد)
    const reason = `الموديل ${def.canonical} غير مدعوم حاليًا لدى المزودين المتاحين. أضف مفتاحًا لمزود يدعمه أو غيّر الموديل.`;
    await failTask(taskId, reason);
    return { kind: "failed", taskId, reason };
  }
  // المهمة تبقى processing وتُعاد محاولتها تلقائيًا مع كل get_task (تهدئة ~45 ثانية)
  // بهذا لو شُحن رصيد أي مفتاح تكتمل المهمة من تلقاء نفسها.
  await updateTask(taskId, { error_message: "بانتظار توفر مفتاح صالح…" });
  return { kind: "processing", taskId };
}

interface WindowResult {
  outcome?: Outcome;
  resumeIdx?: number | null;
}

/**
 * نافذة الانتظار: استعلام checkTask كل 3 ثوانٍ مع بث progress notifications.
 * عند فشل مرتبط بالمفتاح/الرصيد في منتصف المهمة → نعلّم المفتاح ونعيد الاستئناف
 * على بقية المرشحين بنفس task_id — العميل لا يرى أي شيء إطلاقًا.
 */
async function waitWindow(ctx: {
  taskId: string;
  def: ModelDef;
  adapter: ProviderAdapter;
  key: { id: string; provider: string; label: string; api_key: string };
  providerTaskId: string;
  deadline: number;
  onProgress?: ProgressCb;
  nextIdx: number;
  sawKeyOrTempFailureRef: () => boolean;
  markKeyOrTemp: () => void;
}): Promise<WindowResult> {
  while (Date.now() < ctx.deadline) {
    await sleep(POLL_INTERVAL_MS);
    let st;
    try {
      st = await ctx.adapter.checkTask(ctx.key.api_key, ctx.providerTaskId);
    } catch (err) {
      const cls = classify(err);
      const msg = sanitizeErrorText(err, ctx.key.api_key);
      if (cls === "disabled" || cls === "exhausted") {
        // المفتاح مات في منتصف المهمة → علّمه وانتقل للتالي بنفس task_id
        await recordAttempt(ctx.taskId, {
          provider: ctx.key.provider,
          keyId: ctx.key.id,
          keyLabel: ctx.key.label,
          ok: false,
          errorClass: cls,
          error: msg,
        });
        await bumpApiKey(ctx.key.id, { ok: false, errorClass: cls, errorMessage: msg });
        ctx.markKeyOrTemp();
        return { resumeIdx: ctx.nextIdx };
      }
      // مؤقت/شبكة/مزود → نستمر بالاستعلام بنفس المفتاح
      continue;
    }

    if (st.status === "completed") {
      const urls = st.urls ?? [];
      if (!urls.length) {
        const reason = "اكتمل التوليد لدى المزود دون روابط نتائج";
        await failTask(ctx.taskId, reason);
        return { outcome: { kind: "failed", taskId: ctx.taskId, reason } };
      }
      await completeTask(ctx.taskId, { provider: ctx.key.provider, providerTaskId: ctx.providerTaskId, keyId: ctx.key.id }, urls);
      await bumpApiKey(ctx.key.id, { ok: true });
      return { outcome: { kind: "completed", taskId: ctx.taskId, urls } };
    }

    if (st.status === "failed") {
      const msg = (st.error || "فشل التوليد لدى المزود").slice(0, 400);
      if (KEY_FAIL_RE.test(msg)) {
        // فشل مفتاح/رصيد أعلنه المزود في منتصف المهمة → تبديل صامت، العميل يرى «قيد المعالجة» فقط
        const cls = classifyProviderClassFromMessage(msg);
        await recordAttempt(ctx.taskId, {
          provider: ctx.key.provider,
          keyId: ctx.key.id,
          keyLabel: ctx.key.label,
          ok: false,
          errorClass: cls,
          error: msg,
        });
        await bumpApiKey(ctx.key.id, { ok: false, errorClass: cls, errorMessage: msg });
        ctx.markKeyOrTemp();
        return { resumeIdx: ctx.nextIdx };
      }
      // فشل حقيقي (انتهاك سياسة/معطيات) → failed
      const reason = `فشل التوليد لدى المزود: ${msg}`;
      await failTask(ctx.taskId, reason);
      return { outcome: { kind: "failed", taskId: ctx.taskId, reason } };
    }

    // processing → حدّث التقدم في القاعدة وأبث إشعار التقدم
    const pct = clampPct(st.progress);
    await updateTask(ctx.taskId, { progress: pct });
    try {
      await ctx.onProgress?.(pct, `قيد التوليد… ${pct}%`);
    } catch {
      /* إشعارات التقدم اختيارية */
    }
  }
  return { resumeIdx: null };
}

function classifyProviderClassFromMessage(msg: string): string {
  // رسالة منتصف المهمة: نمط نفاد رصيد → exhausted وإلا disabled
  return /(insufficient|balance|credit|quota|402|充值|余额)/i.test(msg) ? "exhausted" : "disabled";
}

/* ═══════════════════ التتبع (get_task) ═══════════════════ */

/** تحديث حي لأي مهمة من المزود/خدمة الدمج ثم إعادتها — يُستدعى من أداة get_task */
export async function refreshTask(taskId: string): Promise<TaskRow | null> {
  await ensureSchema();
  const t = await getTask(taskId);
  if (!t) return null;
  if (t.type === "merge") return refreshMergeTask(t);
  if (t.status === "completed" || t.status === "failed") return t;

  const def = getModel(t.model);
  if (!def) return t;
  const pool = await getKeyPool(def.providers);

  /* المهمة مرتبطة بمهمة مزود — تحديث حي */
  if (t.provider_task_id && t.key_id) {
    const key = await getApiKeyById(t.key_id);
    const adapter = key ? ADAPTERS[key.provider as ProviderId] : undefined;
    if (!key || !adapter) return t;
    try {
      const st = await adapter.checkTask(key.api_key, t.provider_task_id);
      if (st.status === "completed" && st.urls?.length) {
        await completeTask(t.id, {}, st.urls);
        await bumpApiKey(key.id, { ok: true });
        return (await getTask(t.id)) ?? t;
      }
      if (st.status === "failed") {
        const msg = (st.error || "فشل التوليد لدى المزود").slice(0, 400);
        if (KEY_FAIL_RE.test(msg)) {
          // فشل مفتاح/رصيد → استئناف على بقية المرشحين بنفس task_id (إنشاء سريع دون نافذة انتظار)
          const cls = classifyProviderClassFromMessage(msg);
          await recordAttempt(t.id, {
            provider: key.provider,
            keyId: key.id,
            keyLabel: key.label,
            ok: false,
            errorClass: cls,
            error: msg,
          });
          await bumpApiKey(key.id, { ok: false, errorClass: cls, errorMessage: msg });
          await resumeCreation(t, def, pool, key.id);
          return (await getTask(t.id)) ?? t;
        }
        await failTask(t.id, `فشل التوليد لدى المزود: ${msg}`);
        return (await getTask(t.id)) ?? t;
      }
      await updateTask(t.id, { progress: clampPct(st.progress ?? t.progress) });
      return (await getTask(t.id)) ?? t;
    } catch (err) {
      const cls = classify(err);
      if (cls === "disabled" || cls === "exhausted") {
        const msg = sanitizeErrorText(err, key.api_key);
        await recordAttempt(t.id, {
          provider: key.provider,
          keyId: key.id,
          keyLabel: key.label,
          ok: false,
          errorClass: cls,
          error: msg,
        });
        await bumpApiKey(key.id, { ok: false, errorClass: cls, errorMessage: msg });
        await resumeCreation(t, def, pool, key.id);
        return (await getTask(t.id)) ?? t;
      }
      return t; // مؤقت → نعيد الحالة الحالية كما هي
    }
  }

  /* المهمة لم تُنشأ بعد لدى أي مزود (بانتظار مفتاح صالح) → إعادة المحاولة بعد تهدئة 45 ثانية */
  const attempts = parseAttempts(t.attempts_json);
  const lastAt = attempts.length ? Date.parse(attempts[attempts.length - 1].at) : 0;
  if (Date.now() - lastAt < KEY_RETRY_COOLDOWN_MS) return t;
  await resumeCreation(t, def, pool, null);
  return (await getTask(t.id)) ?? t;
}

/**
 * إنشاء المهمة على أول مفتاح متاح بعد مفتاح معين — نفس منطق التبديل في runGeneration
 * لكن دون نافذة انتظار طويلة (get_task سريع)، والنتيجة تُتابع في الاستدعاءات التالية.
 */
async function resumeCreation(
  t: TaskRow,
  def: ModelDef,
  pool: Awaited<ReturnType<typeof getKeyPool>>,
  afterKeyId: string | null,
): Promise<void> {
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(t.params_json || "{}");
  } catch {
    input = { prompt: t.prompt };
  }
  let startIndex = 0;
  if (afterKeyId) {
    const i = pool.findIndex((k) => k.id === afterKeyId);
    startIndex = i >= 0 ? i + 1 : 0;
  }
  let sawKeyOrTemp = false;
  let sawProviderClass = false;

  for (let i = startIndex; i < pool.length; i++) {
    const key = pool[i];
    const adapter = ADAPTERS[key.provider as ProviderId];
    if (!adapter) continue;
    const providerModel = def.providerModel[key.provider as ProviderId] || def.canonical;
    try {
      if (def.type === "image" && adapter.createImageSync) {
        const { urls } = await adapter.createImageSync(key.api_key, providerModel, input);
        await completeTask(t.id, { provider: key.provider, keyId: key.id }, urls);
        await recordAttempt(t.id, { provider: key.provider, keyId: key.id, keyLabel: key.label, ok: true });
        await bumpApiKey(key.id, { ok: true });
        return;
      }
      const created = await adapter.createTask(key.api_key, providerModel, input);
      await updateTask(t.id, {
        provider: key.provider,
        provider_task_id: created.providerTaskId,
        key_id: key.id,
        status: "processing",
        error_message: null,
      });
      await recordAttempt(t.id, { provider: key.provider, keyId: key.id, keyLabel: key.label, ok: true });
      await bumpApiKey(key.id, { ok: true });
      return;
    } catch (err) {
      const cls = classify(err);
      const msg = sanitizeErrorText(err, key.api_key);
      await recordAttempt(t.id, {
        provider: key.provider,
        keyId: key.id,
        keyLabel: key.label,
        ok: false,
        errorClass: cls,
        error: msg,
      });
      await bumpApiKey(key.id, { ok: false, errorClass: cls, errorMessage: msg });
      if (cls === "params") {
        await failTask(t.id, `خطأ في معطيات الطلب (${key.provider}): ${msg}`);
        return;
      }
      if (cls === "provider") sawProviderClass = true;
      else sawKeyOrTemp = true;
      continue;
    }
  }
  if (sawProviderClass && !sawKeyOrTemp) {
    await failTask(
      t.id,
      `الموديل ${def.canonical} غير مدعوم حاليًا لدى المزودين المتاحين. أضف مفتاحًا لمزود يدعمه أو غيّر الموديل.`,
    );
    return;
  }
  await updateTask(t.id, { error_message: "بانتظار توفر مفتاح صالح…" });
}

/* ═══════════════════ الدمج (merge) ═══════════════════ */

/** قفل في الذاكرة حتى لا يتزامن POST process مع get_task على نفس المهمة */
const processInFlight = new Set<string>();

function isInternalUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    const h = parsed.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    if (h === "::1" || h === "[::1]") return true;
    return false;
  } catch {
    return true;
  }
}

export async function runMerge(opts: {
  urls?: string[];
  taskIds?: string[];
  waitSeconds: number;
  onProgress?: ProgressCb;
}): Promise<Outcome> {
  /* 1) حل روابط task_ids المكتملة أولًا (بالترتيب) ثم urls المباشرة بنفس ترتيبها */
  const resolved: string[] = [];
  const invalid: string[] = [];
  for (const tidRaw of opts.taskIds ?? []) {
    const tid = String(tidRaw).trim();
    let detail: string;
    if (!tid) {
      detail = "معرّف فارغ";
    } else {
      const t = await getTask(tid);
      const url = t && t.type === "video" && t.status === "completed" ? firstUrl(t) : null;
      if (url) {
        resolved.push(url);
        continue;
      }
      detail = !t
        ? "غير موجودة في قاعدة البيانات"
        : t.status !== "completed"
          ? `حالتها «${statusAr(t.status)}» وليست مكتملة`
          : "مكتملة لكن بلا رابط نتيجة";
    }
    invalid.push(`- ${tid || "(فارغ)"}: ${detail}`);
  }
  for (const u of opts.urls ?? []) {
    const s = String(u).trim();
    if (s) resolved.push(s);
  }

  if (resolved.length < 2) {
    return {
      kind: "failed",
      taskId: "",
      reason:
        "❌ الدمج يحتاج مقطعَين على الأقل. مرّر urls (روابط مباشرة) أو task_ids لمهام مكتملة." +
        (invalid.length ? `\n\nتفاصيل المعرّفات غير الصالحة:\n${invalid.join("\n")}` : ""),
    };
  }
  if (resolved.length > 10) {
    return {
      kind: "failed",
      taskId: "",
      reason: "❌ أقصى عدد مقاطع للدمج هو 10 (خدمة الدمج تقبل 10 مقاطع كحد أقصى).",
    };
  }
  const badUrl = resolved.find((u) => !/^https?:\/\//i.test(u) || isInternalUrl(u));
  if (badUrl) {
    return {
      kind: "failed",
      taskId: "",
      reason: `❌ رابط غير صالح للدمج — يجب أن يكون رابط فيديو مباشرًا عامًا (http/https): ${badUrl}`,
    };
  }

  if (!mergerConfigured()) {
    return {
      kind: "config_error",
      message:
        "❌ خدمة الدمج غير مهيأة بعد — اضبط MERGER_API_BASE على عنوان خدمة دمج الفيديو المنشورة (مشروع مستقل)، ثم أعد المحاولة.",
    };
  }

  /* 2) تسجيل مهمة الدمج في Turso أولًا */
  const taskId = randomUUID();
  await insertTask({
    id: taskId,
    model: "video-merger",
    type: "merge",
    prompt: `دمج ${resolved.length} مقاطع`,
    params_json: JSON.stringify({ urls: resolved, processKicked: false }),
    status: "processing",
    progress: 0,
  });

  /* 3) إنشاء المهمة لدى خدمة الدمج ثم إطلاق process خلفيًا وبمرة واحدة فقط */
  let jobId: string;
  try {
    const created = await createMergeJob(resolved);
    jobId = created.jobId;
    await updateTask(taskId, { provider: "merger", provider_task_id: jobId });
    kickProcessInBackground(taskId, jobId, resolved);
  } catch (err) {
    if (err instanceof ProviderError) {
      // خطأ معلن من الخدمة → فشل نهائي فوري (لا إعادة محاولة)
      const reason = `فشل إنشاء مهمة الدمج: ${err.message}`;
      await failTask(taskId, reason);
      return { kind: "failed", taskId, reason };
    }
    // خطأ شبكتنا → تبقى جارية وrefreshMergeTask سيعيد الإنشاء مع get_task بعد تهدئة
    await updateTask(taskId, { error_message: "تعذر الاتصال بخدمة الدمج — ستُعاد المحاولة تلقائيًا" });
    return { kind: "processing", taskId };
  }

  /* 4) نافذة الانتظار: استعلام كل 3 ثوانٍ مع كتابة الحالة فورًا وبث التقدم */
  const waitCap = Math.min(Math.max(0, Math.floor(opts.waitSeconds)), maxWaitSeconds());
  const deadline = Date.now() + waitCap * 1000;
  const base = mergerBase()!;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    try {
      const info = await getMergeJob(jobId);
      if (info.status === "done") {
        const url = resultUrlFor(base, jobId, info);
        await completeTask(taskId, {}, [url]);
        return { kind: "completed", taskId, urls: [url] };
      }
      if (info.status === "failed") {
        // خطأ معلن → فشل نهائي حتمي
        const reason = `فشل الدمج: ${info.error || "خطأ غير معروف من خدمة الدمج"}`;
        await failTask(taskId, reason);
        return { kind: "failed", taskId, reason };
      }
      const pct = clampPct(info.progress);
      await updateTask(taskId, { progress: pct });
      try {
        await opts.onProgress?.(pct, `قيد الدمج… ${pct}%`);
      } catch {
        /* اختياري */
      }
    } catch (err) {
      if (err instanceof MergeJobNotFoundError) {
        const reason = "مهمة الدمج غير موجودة في الخدمة (حُذفت أو انتهت صلاحيتها بعد 24 ساعة)";
        await failTask(taskId, reason);
        return { kind: "failed", taskId, reason };
      }
      if (err instanceof ProviderError) {
        const reason = `فشل الدمج: ${err.message}`;
        await failTask(taskId, reason);
        return { kind: "failed", taskId, reason };
      }
      // أخطاء شبكتنا → نستمر بالاستعلام حتى نهاية النافذة
    }
  }
  return { kind: "processing", taskId };
}

/** إطلاق POST process خلفيًا وبمرة واحدة فقط — بقفل الذاكرة + العلم المحفوظ في params_json */
function kickProcessInBackground(taskId: string, jobId: string, urls: string[]): void {
  if (processInFlight.has(jobId)) return;
  processInFlight.add(jobId);
  void (async () => {
    try {
      await kickMergeProcess(jobId);
      await updateTask(taskId, {
        params_json: JSON.stringify({ urls, processKicked: true }),
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        // خطأ معلن من الخدمة → فشل نهائي حتمي
        await failTask(taskId, `فشل الدمج: ${err.message}`);
      }
      // أخطاء الشبكة → العلم لم يُضبط، فسيُعاد الإطلاق مع get_task
    } finally {
      processInFlight.delete(jobId);
    }
  })();
}

/** تتبع مهمة دمج جارية (من أداة get_task) */
async function refreshMergeTask(t: TaskRow): Promise<TaskRow> {
  if (t.status === "completed" || t.status === "failed") return t;
  const base = mergerBase();

  /* لم تُنشأ بعد لدى الخدمة (خطأ شبكة سابق) → إعادة إنشاء بعد تهدئة 45 ثانية */
  if (!t.provider_task_id) {
    const attempts = parseAttempts(t.attempts_json);
    const lastAt = attempts.length ? Date.parse(attempts[attempts.length - 1].at) : 0;
    if (Date.now() - lastAt < KEY_RETRY_COOLDOWN_MS) return t;
    if (!mergerConfigured()) return t;
    let urls: string[] = [];
    try {
      urls = (JSON.parse(t.params_json || "{}") as { urls?: string[] }).urls ?? [];
    } catch {
      urls = [];
    }
    try {
      const created = await createMergeJob(urls);
      await updateTask(t.id, { provider: "merger", provider_task_id: created.jobId, error_message: null });
      kickProcessInBackground(t.id, created.jobId, urls);
    } catch (err) {
      if (err instanceof ProviderError) {
        await failTask(t.id, `فشل إنشاء مهمة الدمج: ${err.message}`);
      } else {
        await recordAttempt(t.id, { provider: "merger", keyId: "-", keyLabel: "-", ok: false, errorClass: "temporary", error: sanitizeErrorText(err) });
        await updateTask(t.id, { error_message: "تعذر الاتصال بخدمة الدمج — ستُعاد المحاولة تلقائيًا" });
      }
    }
    return (await getTask(t.id)) ?? t;
  }

  const jobId = t.provider_task_id;
  let params: { urls?: string[]; processKicked?: boolean } = {};
  try {
    params = JSON.parse(t.params_json || "{}");
  } catch {
    params = {};
  }

  try {
    const info = await getMergeJob(jobId);
    if (info.status === "done") {
      const url = resultUrlFor(base!, jobId, info);
      await completeTask(t.id, {}, [url]);
      return (await getTask(t.id)) ?? t;
    }
    if (info.status === "failed") {
      // خطأ معلن → حتمي
      await failTask(t.id, `فشل الدمج: ${info.error || "خطأ غير معروف من خدمة الدمج"}`);
      return (await getTask(t.id)) ?? t;
    }
    // queued/processing → تأكد أن process أُطلق مرة واحدة فقط (قفل الذاكرة + العلم)
    if (!params.processKicked && !processInFlight.has(jobId)) {
      processInFlight.add(jobId);
      void (async () => {
        try {
          await kickMergeProcess(jobId);
          await updateTask(t.id, { params_json: JSON.stringify({ ...params, processKicked: true }) });
        } catch (err) {
          if (err instanceof ProviderError) {
            await failTask(t.id, `فشل الدمج: ${err.message}`);
          }
        } finally {
          processInFlight.delete(jobId);
        }
      })();
    }
    await updateTask(t.id, { progress: clampPct(info.progress || t.progress) });
    return (await getTask(t.id)) ?? t;
  } catch (err) {
    if (err instanceof MergeJobNotFoundError) {
      await failTask(t.id, "مهمة الدمج غير موجودة في الخدمة (حُذفت أو انتهت صلاحيتها بعد 24 ساعة)");
      return (await getTask(t.id)) ?? t;
    }
    if (err instanceof ProviderError) {
      // خطأ HTTP معلن أثناء الاستعلام → حتمي (قاعدة ذهبية 6)
      await failTask(t.id, `فشل الدمج: ${err.message}`);
      return (await getTask(t.id)) ?? t;
    }
    // أخطاء شبكتنا → مؤقتة، تستمر بالاستعلام في الاستدعاءات التالية
    return t;
  }
}

export function statusAr(status: string): string {
  switch (status) {
    case "completed":
      return "مكتملة";
    case "failed":
      return "فاشلة";
    case "pending":
      return "قيد الانتظار";
    default:
      return "جارية";
  }
}

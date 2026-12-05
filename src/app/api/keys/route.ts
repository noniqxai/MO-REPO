import { randomUUID } from "node:crypto";
import {
  ensureSchema,
  listApiKeys,
  findApiKey,
  insertApiKey,
} from "@/lib/turso";
import { maskKey } from "@/lib/errors";

export const runtime = "nodejs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" } as const;
const PROVIDERS = ["kie", "cometapi"] as const;

/** المفتاح الكامل لا يُعاد في أي استجابة — إخفاء المفاتيح إلزامي (قاعدة ذهبية 9) */
function maskedKey(k: {
  id: string;
  provider: string;
  label: string;
  api_key: string;
  status: string;
  usage_count: number;
  success_count: number;
  fail_count: number;
  last_used_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
}) {
  return {
    id: k.id,
    provider: k.provider,
    label: k.label,
    masked: maskKey(k.api_key),
    status: k.status,
    usage_count: k.usage_count,
    success_count: k.success_count,
    fail_count: k.fail_count,
    last_used_at: k.last_used_at,
    last_checked_at: k.last_checked_at,
    last_error: k.last_error,
    created_at: k.created_at,
  };
}

export async function GET() {
  try {
    const keys = await listApiKeys();
    return Response.json({ keys: keys.map(maskedKey) }, { headers: JSON_HEADERS });
  } catch (err) {
    return Response.json(
      { error: `تعذر جلب المفاتيح: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500, headers: JSON_HEADERS },
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as
      | { provider?: string; api_key?: string; label?: string }
      | null;
    const provider = body?.provider?.trim();
    const apiKey = body?.api_key?.trim();
    const label = (body?.label ?? "").trim().slice(0, 100);

    if (!provider || !PROVIDERS.includes(provider as (typeof PROVIDERS)[number])) {
      return Response.json(
        { error: "المزود غير صالح — القيم المقبولة: kie أو cometapi" },
        { status: 400, headers: JSON_HEADERS },
      );
    }
    if (!apiKey || apiKey.length < 8) {
      return Response.json(
        { error: "أدخل مفتاحًا صالحًا (8 أحرف على الأقل)" },
        { status: 400, headers: JSON_HEADERS },
      );
    }

    // رفض التكرار لنفس المزود
    const existing = await findApiKey(provider, apiKey);
    if (existing) {
      return Response.json(
        { error: "هذا المفتاح مُضاف مسبقًا لنفس المزود — لا يمكن تكراره" },
        { status: 409, headers: JSON_HEADERS },
      );
    }

    const id = randomUUID();
    await insertApiKey({ id, provider, label, api_key: apiKey });
    const keys = await listApiKeys();
    const created = keys.find((k) => k.id === id)!;
    return Response.json({ key: maskedKey(created) }, { status: 201, headers: JSON_HEADERS });
  } catch (err) {
    return Response.json(
      { error: `تعذر إضافة المفتاح: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500, headers: JSON_HEADERS },
    );
  }
}

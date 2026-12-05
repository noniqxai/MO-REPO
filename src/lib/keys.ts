import { ensureSchema, type ApiKeyRow } from "./turso";
import { getTurso } from "./turso";
import type { InValue } from "@libsql/client";

/**
 * جلب تجمع المفاتيح المتاحة لمزودات محددة — بالترتيب التسلسلي الصارم حسب ترتيب الإضافة
 * (أول مفتاح أُضيف يُجرَّب أولًا ثم الثاني ثم التالي) — هذا مقصود وليس round-robin ولا
 * «الأقل استخدامًا أولًا». المفتاح المستنزف (exhausted) يبقى في القائمة والقاعدة ولا يُستبعد —
 * الاستثناء الوحيد هو التعطيل اليدوي (disabled).
 */
export async function getKeyPool(providers: readonly string[]): Promise<ApiKeyRow[]> {
  await ensureSchema();
  const list = [...providers];
  const placeholders = list.map(() => "?").join(", ");
  const rs = await getTurso().execute({
    sql: `SELECT * FROM api_keys
          WHERE status != 'disabled' AND provider IN (${placeholders})
          ORDER BY created_at ASC, id ASC`,
    args: list as InValue[],
  });
  return rs.rows.map((row) => ({
    id: String(row.id),
    provider: String(row.provider),
    label: String(row.label ?? ""),
    api_key: String(row.api_key),
    status: String(row.status ?? "active"),
    usage_count: Number(row.usage_count ?? 0),
    success_count: Number(row.success_count ?? 0),
    fail_count: Number(row.fail_count ?? 0),
    last_used_at: (row.last_used_at as string) ?? null,
    last_checked_at: (row.last_checked_at as string) ?? null,
    last_error: (row.last_error as string) ?? null,
    created_at: String(row.created_at ?? ""),
  }));
}

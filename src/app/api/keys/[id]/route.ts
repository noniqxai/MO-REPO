import { getApiKeyById, setApiKeyStatus, deleteApiKey } from "@/lib/turso";
import { maskKey } from "@/lib/errors";

export const runtime = "nodejs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" } as const;

/** تعطيل/تنشيط يدوي للمفتاح — PATCH { status: "active" | "disabled" } */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { status?: string } | null;
  const status = body?.status;
  if (status !== "active" && status !== "disabled") {
    return Response.json(
      { error: "الحالة المقبولة: active أو disabled فقط" },
      { status: 400, headers: JSON_HEADERS },
    );
  }
  const key = await getApiKeyById(id);
  if (!key) {
    return Response.json({ error: "المفتاح غير موجود" }, { status: 404, headers: JSON_HEADERS });
  }
  await setApiKeyStatus(id, status);
  const updated = await getApiKeyById(id);
  return Response.json(
    {
      key: updated && {
        id: updated.id,
        provider: updated.provider,
        label: updated.label,
        masked: maskKey(updated.api_key),
        status: updated.status,
        usage_count: updated.usage_count,
        success_count: updated.success_count,
        fail_count: updated.fail_count,
        last_used_at: updated.last_used_at,
        last_error: updated.last_error,
        created_at: updated.created_at,
      },
    },
    { headers: JSON_HEADERS },
  );
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const key = await getApiKeyById(id);
  if (!key) {
    return Response.json({ error: "المفتاح غير موجود" }, { status: 404, headers: JSON_HEADERS });
  }
  await deleteApiKey(id);
  return Response.json({ ok: true }, { headers: JSON_HEADERS });
}

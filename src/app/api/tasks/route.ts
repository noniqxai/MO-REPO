import { firstUrl } from "@/lib/orchestrator";
import { listRecentTasks, taskStats } from "@/lib/turso";

export const runtime = "nodejs";

/** لوحة المهام — إحصائيات + أحدث المهام (بلا أي بيانات حساسة) */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") || 20);
    const type = url.searchParams.get("type") || undefined;
    const status = url.searchParams.get("status") || undefined;
    const stats = await taskStats();
    const rows = await listRecentTasks(isFinite(limit) ? limit : 20, { type, status });
    const tasks = rows.map((t) => {
      let attempts = 0;
      try {
        const parsed = JSON.parse(t.attempts_json || "[]");
        attempts = Array.isArray(parsed) ? parsed.length : 0;
      } catch {
        attempts = 0;
      }
      let urls: string[] = [];
      try {
        const parsed = JSON.parse(t.result_urls_json || "[]");
        if (Array.isArray(parsed)) urls = parsed.filter((u) => typeof u === "string");
      } catch {
        urls = [];
      }
      return {
        id: t.id,
        type: t.type,
        model: t.model,
        provider: t.provider,
        status: t.status,
        progress: t.progress,
        prompt: t.prompt.slice(0, 140),
        urls,
        url: firstUrl(t),
        error_message: t.error_message,
        attempts,
        created_at: t.created_at,
        updated_at: t.updated_at,
      };
    });
    return Response.json({ stats, tasks });
  } catch (err) {
    return Response.json(
      { error: `تعذر جلب المهام: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    );
  }
}

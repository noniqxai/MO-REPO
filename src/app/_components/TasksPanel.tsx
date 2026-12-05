"use client";

import { useCallback, useEffect, useState } from "react";

interface TaskRow {
  id: string;
  type: string;
  model: string;
  provider: string | null;
  status: string;
  progress: number;
  prompt: string;
  urls: string[];
  url: string | null;
  error_message: string | null;
  attempts: number;
  created_at: string;
}

interface Stats {
  total: number;
  completed: number;
  failed: number;
  processing: number;
}

const typeMeta: Record<string, { label: string; cls: string }> = {
  image: { label: "صورة", cls: "bg-cyan-500/15 text-cyan-300 border-cyan-500/30" },
  video: { label: "فيديو", cls: "bg-violet-500/15 text-violet-300 border-violet-500/30" },
  merge: { label: "دمج", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
};

const statusMeta: Record<string, { label: string; cls: string }> = {
  completed: { label: "مكتملة", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  failed: { label: "فاشلة", cls: "bg-rose-500/15 text-rose-300 border-rose-500/30" },
  processing: { label: "جارية", cls: "bg-sky-500/15 text-sky-300 border-sky-500/30 animate-pulse" },
  pending: { label: "قيد الانتظار", cls: "bg-slate-500/15 text-slate-400 border-slate-500/30" },
};

function fmtDate(s: string): string {
  try {
    const d = new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z");
    return d.toLocaleString("ar", { hour12: false, dateStyle: "short", timeStyle: "medium" });
  } catch {
    return s;
  }
}

export default function TasksPanel({ refreshSignal }: { refreshSignal: number }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [tasks, setTasks] = useState<TaskRow[]>([]);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/tasks?limit=20");
      const j = await r.json();
      setStats(j.stats ?? null);
      setTasks(j.tasks ?? []);
    } catch {
      /* نترك البيانات كما هي */
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 5000); // تحديث تلقائي كل ~5 ثوانٍ
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (refreshSignal) load();
  }, [refreshSignal, load]);

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.04] p-5 backdrop-blur">
      <h2 className="mb-4 text-lg font-bold">ب) لوحة المهام</h2>

      {/* شرائح الإحصائيات */}
      <div className="mb-4 grid grid-cols-4 gap-2">
        {[
          { label: "إجمالي", value: stats?.total, cls: "border-white/10 text-slate-200" },
          { label: "مكتملة", value: stats?.completed, cls: "border-emerald-500/30 text-emerald-300" },
          { label: "فاشلة", value: stats?.failed, cls: "border-rose-500/30 text-rose-300" },
          { label: "جارية", value: stats?.processing, cls: "border-sky-500/30 text-sky-300" },
        ].map((s) => (
          <div key={s.label} className={`rounded-xl border bg-black/20 px-2 py-2.5 text-center ${s.cls}`}>
            <div className="text-xl font-extrabold">{s.value ?? "—"}</div>
            <div className="text-[11px] opacity-80">{s.label}</div>
          </div>
        ))}
      </div>

      {/* قائمة المهام */}
      <div className="space-y-3">
        {tasks.length === 0 && (
          <p className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-500">
            لا توجد مهام بعد — أول عملية توليد ستظهر هنا حية
          </p>
        )}
        {tasks.map((t) => {
          const tp = typeMeta[t.type] ?? typeMeta.image;
          const st = statusMeta[t.status] ?? statusMeta.pending;
          return (
            <div key={t.id} className="rounded-xl border border-white/10 bg-black/20 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${tp.cls}`}>{tp.label}</span>
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${st.cls}`}>{st.label}</span>
                <code dir="ltr" className="rounded bg-black/40 px-1.5 py-0.5 text-[10px] text-slate-400">{t.model}</code>
                {t.attempts > 0 && (
                  <span className="rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-400">
                    المحاولات: {t.attempts}
                  </span>
                )}
                <span className="ms-auto text-[10px] text-slate-500">{fmtDate(t.created_at)}</span>
              </div>

              {t.status !== "completed" && (
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-gradient-to-l from-cyan-400 to-violet-400 transition-all duration-500"
                    style={{ width: `${Math.max(3, t.progress)}%` }}
                  />
                </div>
              )}

              {t.prompt && <p className="mt-2 line-clamp-2 text-xs text-slate-300">{t.prompt}</p>}
              {t.status === "failed" && t.error_message && (
                <p className="mt-1 line-clamp-2 text-[11px] text-rose-300/90" title={t.error_message}>
                  {t.error_message}
                </p>
              )}
              {t.status === "completed" && t.urls.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {t.urls.slice(0, 3).map((u, i) => (
                    <a
                      key={i}
                      href={u}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-semibold text-emerald-300 transition hover:brightness-125"
                    >
                      فتح الرابط ↗
                    </a>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

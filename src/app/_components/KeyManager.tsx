"use client";

import { useCallback, useEffect, useState } from "react";

interface KeyRow {
  id: string;
  provider: string;
  label: string;
  masked: string;
  status: "active" | "exhausted" | "disabled";
  usage_count: number;
  success_count: number;
  fail_count: number;
  last_used_at: string | null;
  last_error: string | null;
  created_at: string;
}

const statusMeta: Record<KeyRow["status"], { label: string; cls: string }> = {
  active: { label: "نشط", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  exhausted: { label: "مستنزف", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  disabled: { label: "معطّل", cls: "bg-slate-500/15 text-slate-400 border-slate-500/30" },
};

const providerLabel: Record<string, string> = { kie: "kie.ai", cometapi: "CometAPI" };

export default function KeyManager({ onChanged }: { onChanged?: () => void }) {
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [provider, setProvider] = useState("kie");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/keys");
      const j = await r.json();
      setKeys(j.keys ?? []);
    } catch {
      /* نترك القائمة كما هي */
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);

  async function addKey() {
    setError("");
    setNotice("");
    if (!apiKey.trim()) {
      setError("أدخل المفتاح أولًا");
      return;
    }
    setBusy(true);
    try {
      const r = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, api_key: apiKey.trim(), label: label.trim() }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        setError(j.error || "فشل إضافة المفتاح");
        return;
      }
      setNotice("تمت الإضافة — سيُجرَّب أولًا عند أول مهمة (الترتيب تسلسلي حسب الإضافة)");
      setApiKey("");
      setLabel("");
      await load();
      onChanged?.();
    } finally {
      setBusy(false);
    }
  }

  async function toggle(k: KeyRow) {
    await fetch(`/api/keys/${k.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: k.status === "disabled" ? "active" : "disabled" }),
    });
    await load();
    onChanged?.();
  }

  async function del(k: KeyRow) {
    if (!window.confirm(`حذف المفتاح ${k.masked}؟`)) return;
    await fetch(`/api/keys/${k.id}`, { method: "DELETE" });
    await load();
    onChanged?.();
  }

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.04] p-5 backdrop-blur">
      <h2 className="mb-1 text-lg font-bold">أ) مدير المفاتيح</h2>
      <p className="mb-4 text-xs text-slate-400">
        أضف عدة مفاتيح لكل مزود — التجربة تسلسلية (أول مفتاح ثم التالي ثم التالي) مع تبديل فوري
        تلقائي عند أي خطأ أو نفاد رصيد دون توقف.
      </p>

      {/* نموذج الإضافة */}
      <div className="mb-4 space-y-2 rounded-xl border border-white/10 bg-black/20 p-3">
        <div className="grid grid-cols-2 gap-2">
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            className="rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-sm outline-none focus:border-cyan-400/50"
          >
            <option value="kie">kie.ai</option>
            <option value="cometapi">CometAPI</option>
          </select>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="تسمية اختيارية"
            className="rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-sm outline-none placeholder:text-slate-500 focus:border-cyan-400/50"
          />
        </div>
        <div className="flex gap-2">
          <input
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="الصق مفتاح API هنا"
            type="password"
            dir="ltr"
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-left text-sm outline-none placeholder:text-slate-500 focus:border-cyan-400/50"
            onKeyDown={(e) => e.key === "Enter" && addKey()}
          />
          <button
            onClick={addKey}
            disabled={busy}
            className="shrink-0 rounded-lg bg-gradient-to-l from-cyan-500 to-sky-600 px-4 py-2 text-sm font-bold text-white transition hover:brightness-110 disabled:opacity-50"
          >
            {busy ? "…" : "إضافة"}
          </button>
        </div>
        {error && <p className="text-xs font-semibold text-rose-300">{error}</p>}
        {notice && <p className="text-xs font-semibold text-emerald-300">{notice}</p>}
      </div>

      {/* القائمة */}
      <div className="space-y-3">
        {keys.length === 0 && (
          <p className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-500">
            لا توجد مفاتيح بعد — أضف أول مفتاح لتبدأ التوليد
          </p>
        )}
        {keys.map((k) => {
          const st = statusMeta[k.status] ?? statusMeta.active;
          return (
            <div key={k.id} className="rounded-xl border border-white/10 bg-black/20 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-cyan-500/10 px-2 py-0.5 text-[11px] font-bold text-cyan-300">
                  {providerLabel[k.provider] ?? k.provider}
                </span>
                <code dir="ltr" className="rounded bg-black/40 px-2 py-0.5 text-[11px] text-slate-300">
                  {k.masked}
                </code>
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${st.cls}`}>{st.label}</span>
                {k.label && <span className="text-[11px] text-slate-400">{k.label}</span>}
                <span className="ms-auto flex gap-1">
                  <button
                    onClick={() => toggle(k)}
                    className="rounded-md border border-white/10 px-2 py-1 text-[11px] font-semibold text-slate-300 transition hover:border-amber-400/40 hover:text-amber-300"
                  >
                    {k.status === "disabled" ? "تنشيط" : "تعطيل"}
                  </button>
                  <button
                    onClick={() => del(k)}
                    className="rounded-md border border-white/10 px-2 py-1 text-[11px] font-semibold text-slate-300 transition hover:border-rose-400/40 hover:text-rose-300"
                  >
                    حذف
                  </button>
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-400">
                <span>استخدم: <b className="text-slate-200">{k.usage_count}</b></span>
                <span>نجاح: <b className="text-emerald-300">{k.success_count}</b></span>
                <span>فشل: <b className="text-rose-300">{k.fail_count}</b></span>
                <span>آخر استخدام: {k.last_used_at ?? "—"}</span>
              </div>
              {k.last_error && (
                <p className="mt-1 truncate text-[11px] text-rose-300/80" title={k.last_error}>
                  آخر خطأ: {k.last_error}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

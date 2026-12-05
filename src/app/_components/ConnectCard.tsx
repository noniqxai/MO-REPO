"use client";

import { useMemo, useState } from "react";
import type { Health } from "./Dashboard";

type Tab = "chatgpt" | "claude" | "cursor";

const tabs: { id: Tab; label: string }[] = [
  { id: "chatgpt", label: "ChatGPT / GPT Agents" },
  { id: "claude", label: "Claude Desktop" },
  { id: "cursor", label: "Cursor / Windsurf / Cline" },
];

const tools: { name: string; desc: string }[] = [
  { name: "generate_image", desc: "توليد صورة من وصف نصي عبر gpt-image-2-6/flare-text-to-image" },
  { name: "generate_video", desc: "توليد فيديو بالصوت المتزامن عبر bytedance/seedance-2-fast مع صورة بداية اختيارية" },
  { name: "merge_videos", desc: "دمج 2–10 مقاطع في فيديو واحد بالترتيب المطلوب (روابط أو معرّفات مهام)" },
  { name: "get_task", desc: "متابعة أي مهمة — توليد أو دمج — بمعرّفها حتى الاكتمال" },
  { name: "list_media", desc: "استعراض أحدث الوسائط المخزنة بروابطها دون إعادة توليد" },
];

function CopyButton({ text, label = "نسخ" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  }
  return (
    <button
      onClick={copy}
      className="shrink-0 rounded-md border border-white/10 bg-black/30 px-2.5 py-1 text-[11px] font-semibold text-slate-300 transition hover:border-cyan-400/40 hover:text-cyan-300"
    >
      {done ? "تم النسخ ✓" : label}
    </button>
  );
}

export default function ConnectCard({ mcpUrl, health }: { mcpUrl: string; health: Health | null }) {
  const [tab, setTab] = useState<Tab>("chatgpt");
  const authRequired = health?.authRequired ?? false;

  const config = useMemo(() => {
    const server: Record<string, unknown> = { url: mcpUrl || "<origin>/mcp" };
    if (authRequired) server.headers = { Authorization: "Bearer <MCP_ACCESS_TOKEN>" };
    if (tab === "claude") server.type = "http";
    return { mcpServers: { "media-generator": server } };
  }, [tab, mcpUrl, authRequired]);

  const json = JSON.stringify(config, null, 2);

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.04] p-5 backdrop-blur">
      <h2 className="mb-4 text-lg font-bold">ج) ربط السيرفر</h2>

      {/* الرابط المطلق */}
      <div className="mb-4 rounded-xl border border-white/10 bg-black/20 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-slate-400">رابط MCP المطلق</span>
          <CopyButton text={mcpUrl} />
        </div>
        <code dir="ltr" className="block truncate rounded bg-black/40 px-2 py-1.5 text-xs text-cyan-300">
          {mcpUrl || "…"}
        </code>
      </div>

      {/* تبويبات الربط */}
      <div className="mb-2 flex flex-wrap gap-1.5">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-lg px-2.5 py-1.5 text-[11px] font-bold transition ${
              tab === t.id
                ? "bg-cyan-500/20 text-cyan-200 border border-cyan-400/40"
                : "border border-white/10 text-slate-400 hover:text-slate-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="relative rounded-xl border border-white/10 bg-black/30 p-3">
        <div className="absolute end-2 top-2">
          <CopyButton text={json} />
        </div>
        <pre dir="ltr" className="max-h-44 overflow-auto text-left text-[11px] leading-relaxed text-slate-300">
          {json}
        </pre>
      </div>
      {tab === "chatgpt" && (
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
          في ChatGPT: <b className="text-slate-200">Settings → Connectors → Create → Custom MCP server</b> وضع
          الرابط في حقل «Server URL».
        </p>
      )}
      {tab === "claude" && (
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
          الصق الكود في ملف <code dir="ltr" className="text-slate-300">claude_desktop_config.json</code> ثم أعد فتح
          التطبيق.
        </p>
      )}
      {tab === "cursor" && (
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
          الصق الكود في <code dir="ltr" className="text-slate-300">mcp.json</code> داخل إعدادات العميل ثم فعّل
          السيرفر.
        </p>
      )}
      {authRequired && (
        <p className="mt-2 text-[11px] font-semibold text-violet-300">
          الحماية مفعّلة: استبدل &lt;MCP_ACCESS_TOKEN&gt; بالتوكن الذي ضبطته في متغيرات البيئة.
        </p>
      )}

      {/* رقائق الأدوات */}
      <div className="mt-4">
        <h3 className="mb-2 text-xs font-bold text-slate-400">الأدوات الخمس</h3>
        <div className="space-y-1.5">
          {tools.map((t) => (
            <div key={t.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-lg bg-black/20 px-2.5 py-1.5">
              <code dir="ltr" className="text-[11px] font-bold text-cyan-300">{t.name}</code>
              <span className="text-[11px] text-slate-400">{t.desc}</span>
            </div>
          ))}
        </div>
      </div>

      {/* الملاحظة الكهرمانية */}
      <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-200">
        الفيديو يحتاج دقائق: يعيد السيرفر task_id فورًا، ويتابَع تلقائيًا بـ get_task كل 10 ثوانٍ — وعند اكتمال
        المهمة يُعرض الرابط في الدردشة ويتوقف. أثناء الانتظار يُبَث تقدم حي (Progress notifications) حتى لا
        تنقطع العملية.
      </div>
    </section>
  );
}

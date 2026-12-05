"use client";

import { useEffect, useState } from "react";
import KeyManager from "./KeyManager";
import TasksPanel from "./TasksPanel";
import ConnectCard from "./ConnectCard";

export interface Health {
  ok: boolean;
  database: string;
  mcpEndpoint: string;
  models: { canonical: string; type: string; providers: string[] }[];
  merger: { base: string | null; healthy: boolean };
  authRequired: boolean;
}

function Badge({ ok, children, amber = false }: { ok?: boolean; children: React.ReactNode; amber?: boolean }) {
  const cls = ok === undefined
    ? "bg-slate-500/15 text-slate-300 border-slate-500/30"
    : ok
      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
      : amber
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-rose-500/15 text-rose-300 border-rose-500/30";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${cls}`}>
      {children}
    </span>
  );
}

export default function Dashboard() {
  const [health, setHealth] = useState<Health | null>(null);
  const [mcpUrl, setMcpUrl] = useState("");
  const [tasksKey, setTasksKey] = useState(0);

  useEffect(() => {
    const load = () =>
      fetch("/api/health")
        .then((r) => r.json())
        .then(setHealth)
        .catch(() => setHealth(null));
    load();
    const t = setInterval(load, 15000);
    setMcpUrl(`${window.location.origin}/mcp`);
    return () => clearInterval(t);
  }, []);

  const dbOk = health ? health.ok && health.database === "turso-connected" : undefined;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      {/* الهيدر */}
      <header className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-extrabold sm:text-3xl">
              <span className="bg-gradient-to-l from-cyan-300 via-sky-400 to-violet-400 bg-clip-text text-transparent">
                MCP Media Generator
              </span>
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              خادم MCP لتوليد الصور والفيديو بالذكاء الاصطناعي ودمج المقاطع — لوحة إدارة عربية
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge ok={dbOk}>{dbOk ? "Turso متصل" : health ? "Turso غير متصل" : "جارٍ الفحص…"}</Badge>
            <Badge ok={health ? health.merger.healthy : undefined} amber>
              {health?.merger.healthy ? "خدمة الدمج متصلة" : "خدمة الدمج غير مهيأة"}
            </Badge>
            {health?.authRequired && <Badge ok={true}>/mcp محمي بالتوكن</Badge>}
          </div>
        </div>
      </header>

      {/* البطاقات الثلاث */}
      <div className="grid items-start gap-6 lg:grid-cols-3">
        <KeyManager onChanged={() => setTasksKey((k) => k + 1)} />
        <TasksPanel refreshSignal={tasksKey} />
        <ConnectCard mcpUrl={mcpUrl} health={health} />
      </div>

      <footer className="mt-10 border-t border-white/10 pt-5 text-center text-xs text-slate-500">
        media-generator-mcp v1.2.0 — خمسة أدوات: generate_image · generate_video · merge_videos · get_task · list_media
      </footer>
    </div>
  );
}

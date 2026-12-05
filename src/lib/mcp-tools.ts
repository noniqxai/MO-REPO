import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getModel } from "./models";
import { listRecentTasks } from "./turso";
import {
  runGeneration,
  runMerge,
  refreshTask,
  statusAr,
  firstUrl,
  type Outcome,
  type ProgressCb,
} from "./orchestrator";

export const SERVER_INFO = { name: "media-generator-mcp", version: "1.2.0" } as const;

/** تعليمات السيرفر تُرسل مع initialize — النص كما هو في المواصفة (يقرأه نموذج الذكاء الاصطناعي) */
export const SERVER_INSTRUCTIONS = `AI media generation server (kie.ai + CometAPI with automatic sequential multi-key failover, plus video merging).
Workflow: call generate_image or generate_video. If the response contains finished URLs, show them to the user.
If it returns a task_id with status PROCESSING, call get_task with that task_id every ~10 seconds until status is completed (show the URL) or failed (explain why).
IMPORTANT: the server automatically switches API keys in strict order on any failure (exhausted balance, invalid key, rate limits) and continues the SAME task under the same task_id — you will never encounter key/balance errors. Never stop or warn the user about keys or balances; just keep polling get_task until the result appears.
To concatenate several finished clips into one video, call merge_videos with 'urls' (direct links) or 'task_ids' (completed video tasks, in merge order); track it with get_task the same way. Note: the merged file is stored on the merging service for ~24 hours only — tell the user to watch/download it promptly.
Use list_media to recall previously generated media from the database.`;

/* ── صياغة الردود (عربية) ── */

function toolResult(text: string, isError = false) {
  const out: { content: { type: "text"; text: string }[]; isError?: boolean } = {
    content: [{ type: "text", text }],
  };
  if (isError) out.isError = true;
  return out;
}

function formatOutcome(type: "image" | "video" | "merge", outcome: Outcome) {
  switch (outcome.kind) {
    case "completed": {
      const url = outcome.urls[0];
      const extra =
        outcome.urls.length > 1
          ? `\n\nروابط إضافية:\n${outcome.urls.slice(1).map((u) => `- ${u}`).join("\n")}`
          : "";
      if (type === "image") {
        return `✅ تم توليد الصورة بنجاح\n\n![image](${url})\n\nالرابط المباشر: ${url}${extra}`;
      }
      if (type === "merge") {
        return `✅ تم دمج المقاطع بنجاح\n\nالرابط المباشر: ${url}${extra}\n\n⚠️ ملف الدمج يُحذف من خدمة الدمج بعد ~24 ساعة — شاهده/نزّله سريعًا.`;
      }
      return `✅ تم توليد الفيديو بنجاح\n\nالرابط المباشر: ${url}${extra}`;
    }
    case "processing":
      return `⏳ المهمة قيد المعالجة — task_id: ${outcome.taskId}\n\nتابع بـ get_task كل ~10 ثوانٍ حتى تكتمل.`;
    case "failed":
      return toolResultText(`❌ فشلت المهمة: ${outcome.reason}`);
    case "no_keys":
    case "config_error":
      return toolResultText(outcome.message);
  }
}

function toolResultText(text: string) {
  return text;
}

function taskToText(t: NonNullable<Awaited<ReturnType<typeof refreshTask>>>): string {
  if (t.status === "completed") {
    const url = firstUrl(t);
    const urls = (() => {
      try {
        const arr = JSON.parse(t.result_urls_json || "[]");
        return Array.isArray(arr) ? (arr as string[]) : url ? [url] : [];
      } catch {
        return url ? [url] : [];
      }
    })();
    const first = urls[0] ?? url ?? "";
    const extra = urls.length > 1 ? `\n\nروابط إضافية:\n${urls.slice(1).map((u) => `- ${u}`).join("\n")}` : "";
    if (t.type === "image") {
      return `✅ تم توليد الصورة بنجاح\n\n![image](${first})\n\nالرابط المباشر: ${first}${extra}`;
    }
    if (t.type === "merge") {
      return `✅ تم دمج المقاطع بنجاح\n\nالرابط المباشر: ${first}${extra}\n\n⚠️ ملف الدمج يُحذف من خدمة الدمج بعد ~24 ساعة — شاهده/نزّله سريعًا.`;
    }
    return `✅ تم توليد الفيديو بنجاح\n\nالرابط المباشر: ${first}${extra}`;
  }
  if (t.status === "failed") {
    return `❌ فشلت المهمة: ${t.error_message || "سبب غير معروف"}`;
  }
  const progressLine = t.progress > 0 && t.progress < 100 ? `\nالتقدم الحالي: ${t.progress}%` : "";
  return `⏳ المهمة قيد المعالجة — task_id: ${t.id}${progressLine}\n\nتابع بـ get_task كل ~10 ثوانٍ حتى تكتمل.`;
}

/* ── إرسال إشعارات التقدم عند توفر progressToken ── */

/* eslint-disable @typescript-eslint/no-explicit-any */
function makeProgressSender(extra: any): ProgressCb | undefined {
  const token =
    extra?._meta?.progressToken ?? extra?.requestInfo?._meta?.progressToken ?? undefined;
  if (token === undefined || token === null) return undefined;
  return async (percent: number, message: string) => {
    try {
      await extra.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress: Math.max(0, Math.min(100, Math.round(percent))),
          total: 100,
          message,
        },
      });
    } catch {
      /* الإشعارات اختيارية — لا تُفشل المهمة أبدًا */
    }
  };
}

/* ── تسجيل الأدوات الخمس — الأوصاف بالإنجليزية (يقرأها العميل) والنتائج بالعربية ── */

export function registerMediaTools(server: McpServer): void {
  /* 1) generate_image */
  server.registerTool(
    "generate_image",
    {
      title: "Generate Image",
      description:
        "Generate an image with gpt-image-2-6/flare-text-to-image (automatic failover across every active API key in strict order). Returns the finished image URL if ready within the wait window; otherwise returns a task_id — call get_task with it every ~10 seconds until completed, then show the URL and stop.",
      inputSchema: {
        prompt: z.string().min(1).describe("What to draw. Detailed prompts give better results."),
        model: z
          .enum(["gpt-image-2-6/flare-text-to-image", "gpt-image-2.6/flare-text-to-image"])
          .default("gpt-image-2-6/flare-text-to-image"),
        aspect_ratio: z
          .enum([
            "auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5",
            "16:9", "9:16", "2:1", "1:2", "21:9", "9:21", "3:1", "1:3",
          ])
          .default("auto"),
        resolution: z.enum(["1K", "2K", "4K"]).default("1K"),
        background: z.enum(["auto", "transparent", "opaque"]).default("auto").describe("Only applied at 1K."),
        output_format: z.enum(["png", "jpeg", "webp", "gif"]).default("png"),
        wait_seconds: z.number().int().min(0).max(240).default(90),
      },
    },
    async (args, extra) => {
      const model = getModel(args.model) ?? undefined;
      const outcome = await runGeneration({
        type: "image",
        modelRaw: model?.canonical ?? args.model,
        input: {
          prompt: args.prompt,
          aspect_ratio: args.aspect_ratio,
          resolution: args.resolution,
          background: args.background,
          output_format: args.output_format,
        },
        waitSeconds: args.wait_seconds,
        onProgress: makeProgressSender(extra),
      });
      const text = formatOutcome("image", outcome);
      return toolResult(
        text,
        outcome.kind === "failed" || outcome.kind === "no_keys" || outcome.kind === "config_error",
      );
    },
  );

  /* 2) generate_video */
  server.registerTool(
    "generate_video",
    {
      title: "Generate Video",
      description:
        "Generate a video with native synchronized audio using bytedance/seedance-2-fast (optional image-to-video via image_url). Videos take minutes: short wait with live progress, then a task_id — track with get_task every ~10 seconds until completed, then show the URL and stop.",
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .max(4096)
          .describe("Scene description. Dialogue in the prompt is spoken in the video."),
        image_url: z.string().describe("Optional public image URL as the first frame (image-to-video).").optional(),
        model: z.enum(["bytedance/seedance-2-fast"]).default("bytedance/seedance-2-fast"),
        aspect_ratio: z.enum(["auto", "1:1", "16:9", "9:16", "3:2", "2:3"]).default("auto"),
        resolution: z.enum(["480p", "720p", "1080p"]).default("480p"),
        enable_audio: z.boolean().default(true),
        duration: z.number().int().min(1).max(15).default(8).describe("Duration in seconds."),
        wait_seconds: z.number().int().min(0).max(240).default(25),
      },
    },
    async (args, extra) => {
      const input: Record<string, unknown> = {
        prompt: args.prompt,
        resolution: args.resolution,
        enable_audio: args.enable_audio,
        duration: args.duration,
      };
      // نموذج seedance على kie لا يقبل "auto" كنسبة أبعاد (مقاس فعليًا: خطأ Invalid aspect ratio)
      // → نحذف الحقل عند auto ليعتمد المزود نسبته الافتراضية
      if (args.aspect_ratio && args.aspect_ratio !== "auto") input.aspect_ratio = args.aspect_ratio;
      if (args.image_url) input.image_url = args.image_url;
      const outcome = await runGeneration({
        type: "video",
        modelRaw: args.model,
        input,
        waitSeconds: args.wait_seconds,
        onProgress: makeProgressSender(extra),
      });
      const text = formatOutcome("video", outcome);
      return toolResult(
        text,
        outcome.kind === "failed" || outcome.kind === "no_keys" || outcome.kind === "config_error",
      );
    },
  );

  /* 3) merge_videos — بدون resolution/fps (خدمة الدمج تثبّت المخرج) والحد 10 مقاطع يُفحص برسالة عربية */
  server.registerTool(
    "merge_videos",
    {
      title: "Merge Videos",
      description:
        "Merge several clips into ONE final video in the given order. Pass 'urls' (public direct video links — like the ones returned by generate_video) or 'task_ids' (COMPLETED video generation tasks; their result URLs are resolved from the database in this order). Usually fast: short wait with live progress, then a merge task_id — track it with get_task. NOTE: the merged file is stored on the merging service for ~24 hours only — tell the user to watch/download it promptly.",
      inputSchema: {
        urls: z
          .array(z.string())
          .describe(
            "Public direct video URLs (http/https) in merge order — the first clip starts the final video. Accepts 2–10 clips; more than 10 is rejected.",
          )
          .optional(),
        task_ids: z
          .array(z.string())
          .describe(
            "Alternative to urls: task_ids of COMPLETED video generation tasks — their result URLs are merged in this order. Accepts 2–10 ids.",
          )
          .optional(),
        wait_seconds: z.number().int().min(0).max(240).default(60),
      },
    },
    async (args, extra) => {
      if ((!args.urls || args.urls.length === 0) && (!args.task_ids || args.task_ids.length === 0)) {
        return toolResult(
          "❌ الدمج يحتاج مقطعَين على الأقل. مرّر urls (روابط مباشرة) أو task_ids لمهام مكتملة.",
          true,
        );
      }
      const outcome = await runMerge({
        urls: args.urls,
        taskIds: args.task_ids,
        waitSeconds: args.wait_seconds,
        onProgress: makeProgressSender(extra),
      });
      const text = formatOutcome("merge", outcome);
      return toolResult(
        text,
        outcome.kind === "failed" || outcome.kind === "no_keys" || outcome.kind === "config_error",
      );
    },
  );

  /* 4) get_task */
  server.registerTool(
    "get_task",
    {
      title: "Get Task",
      description:
        "Track any task by its id — image/video generation AND merging (reads the database and refreshes live from the provider/merging service while processing). Poll it every ~10 seconds; when completed you will find the result URLs — show them to the user and stop polling.",
      inputSchema: {
        task_id: z.string().min(1),
      },
    },
    async (args) => {
      const t = await refreshTask(args.task_id.trim());
      if (!t) {
        return toolResult(`❌ لم يتم العثور على مهمة بالمعرّف: ${args.task_id}`, true);
      }
      return toolResult(taskToText(t), t.status === "failed");
    },
  );

  /* 5) list_media */
  server.registerTool(
    "list_media",
    {
      title: "List Media",
      description:
        "List the most recent images/videos/merges stored with their URLs from the database (no regeneration) — recall previously generated media.",
      inputSchema: {
        type: z.enum(["image", "video", "merge"]).optional(),
        status: z.enum(["completed", "failed", "processing"]).optional(),
        limit: z.number().int().min(1).max(50).default(10),
      },
    },
    async (args) => {
      const rows = await listRecentTasks(args.limit, { type: args.type, status: args.status });
      if (!rows.length) {
        return toolResult("لا توجد وسائط مخزنة بعد — جرّب generate_image أو generate_video أولًا.");
      }
      const typeAr = (t: string) => (t === "image" ? "صورة" : t === "video" ? "فيديو" : "دمج");
      const lines = rows.map((t, i) => {
        const parts = [`${i + 1}) ${typeAr(t.type)} — ${statusAr(t.status)} — ${t.model}`];
        const url = firstUrl(t);
        if (t.status === "completed" && url) parts.push(`   الرابط: ${url}`);
        if (t.status === "failed" && t.error_message) parts.push(`   الخطأ: ${t.error_message.slice(0, 160)}`);
        parts.push(`   المعرّف: ${t.id}`);
        return parts.join("\n");
      });
      return toolResult(`أحدث الوسائط المخزنة (${rows.length}):\n\n${lines.join("\n\n")}`);
    },
  );
}

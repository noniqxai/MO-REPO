/**
 * سجل الموديلات — canonical هو الاسم كما يراه عميل MCP، ونوحّد الصيغ البديلة
 * (شرطات/نقاط) عبر aliases. أسماء الإرسال لكل مزود قابلة للتجاوز بمتغيرات البيئة:
 * KIE_IMAGE_MODEL / KIE_VIDEO_MODEL / COMETAPI_IMAGE_MODEL / COMETAPI_VIDEO_MODEL
 */
export type ProviderId = "kie" | "cometapi";
export type TaskProvider = ProviderId | "merger";
export type MediaType = "image" | "video" | "merge";

export interface ModelDef {
  canonical: string;
  aliases: string[];
  type: MediaType;
  providers: ProviderId[];
  providerModel: Record<ProviderId, string>;
}

// نموذج الفيديو المحدد من المستخدم: bytedance/seedance-2-fast
const KIE_VIDEO_MODEL = process.env.KIE_VIDEO_MODEL || "bytedance/seedance-2-fast";
const KIE_IMAGE_MODEL = process.env.KIE_IMAGE_MODEL || "gpt-image-2-6/flare-text-to-image";
const COMETAPI_IMAGE_MODEL =
  process.env.COMETAPI_IMAGE_MODEL || "gpt-image-2.6-flare-text-to-image";
const COMETAPI_VIDEO_MODEL = process.env.COMETAPI_VIDEO_MODEL || "bytedance/seedance-2-fast";

export const MODELS: ModelDef[] = [
  {
    canonical: "gpt-image-2-6/flare-text-to-image",
    aliases: ["gpt-image-2.6/flare-text-to-image", "gpt-image-2-6 flare-text-to-image"],
    type: "image",
    providers: ["kie", "cometapi"],
    providerModel: { kie: KIE_IMAGE_MODEL, cometapi: COMETAPI_IMAGE_MODEL },
  },
  {
    canonical: "bytedance/seedance-2-fast",
    aliases: ["bytedance/seedance-2.0-fast", "seedance-2-fast", "bytedance seedance-2-fast"],
    type: "video",
    providers: ["kie", "cometapi"],
    providerModel: { kie: KIE_VIDEO_MODEL, cometapi: COMETAPI_VIDEO_MODEL },
  },
];

/* خريطة الأسماء المقبولة (canonical + aliases + صيغ الشرطات/النقاط) → تعريف الموديل */
const aliasMap = new Map<string, ModelDef>();
function variantsOf(name: string): string[] {
  const base = name.trim().toLowerCase();
  return [base, base.replace(/\./g, "-"), base.replace(/-/g, "."), base.replace(/\s+/g, "-")];
}
for (const m of MODELS) {
  for (const v of [m.canonical, ...m.aliases]) {
    for (const vv of variantsOf(v)) {
      if (!aliasMap.has(vv)) aliasMap.set(vv, m);
    }
  }
}

/** توحيد اسم الموديل عبر aliases — غير معروف → null (خطأ معطيات فوري للأداة) */
export function getModel(raw: string): ModelDef | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  return (
    aliasMap.get(key) ??
    aliasMap.get(key.replace(/\./g, "-")) ??
    aliasMap.get(key.replace(/-/g, ".")) ??
    null
  );
}

/** قائمة الموديلات لعرضها في /api/health */
export function modelHealthList(): { canonical: string; type: MediaType; providers: ProviderId[] }[] {
  return MODELS.map((m) => ({ canonical: m.canonical, type: m.type, providers: m.providers }));
}

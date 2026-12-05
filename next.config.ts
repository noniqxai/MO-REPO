import type { NextConfig } from "next";

// لا إعدادات خاصة — كل الاتصالات خارجية عبر HTTP (Turso / kie.ai / CometAPI / خدمة الدمج)
// داخل runtime=nodejs ومناسبة لبيئة serverless على Vercel بلا أي ملفات محلية.
const nextConfig: NextConfig = {};

export default nextConfig;

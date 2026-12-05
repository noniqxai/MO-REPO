import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MCP Media Generator — لوحة الإدارة",
  description:
    "خادم MCP لتوليد الصور والفيديو بالذكاء الاصطناعي ودمج المقاطع — لوحة عربية لإدارة المفاتيح ومتابعة المهام وإعدادات الربط",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    // عربي RTL من أول لحظة — خط Cairo عبر رابط خارجي لا يعتمد على الشبكة وقت البناء
    <html lang="ar" dir="rtl">
      <body className="min-h-screen text-slate-100 antialiased">
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800&display=swap"
        />
        {children}
      </body>
    </html>
  );
}

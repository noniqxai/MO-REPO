import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SERVER_INFO, SERVER_INSTRUCTIONS, registerMediaTools } from "@/lib/mcp-tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" } as const;

/* حماية اختيارية: إن ضُبط MCP_ACCESS_TOKEN يُطلب Bearer token على /mcp */
function checkAuth(request: Request): boolean {
  const expected = process.env.MCP_ACCESS_TOKEN?.trim();
  if (!expected) return true;
  const h = request.headers.get("authorization") || "";
  return h.toLowerCase().startsWith("bearer ") && h.slice(7).trim() === expected;
}

/**
 * خادم MCP على /mcp — SDK الرسمي فقط (لا JSON-RPC يدويًا).
 * نستخدم WebStandardStreamableHTTPServerTransport لأنه يعمل مباشرة مع
 * Request/Response القياسية في Next.js App Router ومناسب لـ Vercel serverless.
 * الوضع عديم الحالة (sessionIdGenerator: undefined): نسخة خادم + نقل لكل طلب،
 * فتعمل tools/list و tools/call دون جلسة محفوظة بين الطلبات — والعميل
 * الذي يرسل mcp-session-id يُقبل أيضًا لأن الترويسة تُتجاهل بهدوء.
 */
async function handleWithServer(request: Request): Promise<Response> {
  const server = new McpServer(SERVER_INFO, { instructions: SERVER_INSTRUCTIONS });
  registerMediaTools(server);

  // نفتح بوابة «تم التهيئة» على هذه النسخة المستقلة (كل POST طلب كامل بذاته)
  (server.server as unknown as { _initialized?: boolean })._initialized = true;

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // وضع عديم الحالة — نقل جديد لكل طلب (إلزامي في هذا الوضع)
  });
  await server.connect(transport);

  let parsedBody: unknown;
  if (request.method === "POST") {
    const bodyText = await request.text();
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : undefined;
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON body" } }),
        { status: 400, headers: JSON_HEADERS },
      );
    }
  }
  return transport.handleRequest(request, { parsedBody });
}

export async function POST(request: Request) {
  if (!checkAuth(request)) {
    return new Response(
      JSON.stringify({ error: "مرفوض: يتطلب /mcp ترويسة Authorization: Bearer <MCP_ACCESS_TOKEN>" }),
      { status: 401, headers: JSON_HEADERS },
    );
  }
  try {
    return await handleWithServer(request);
  } catch (err) {
    console.error("[mcp] request failed:", err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal server error" } }),
      { status: 500, headers: JSON_HEADERS },
    );
  }
}

export async function GET(request: Request) {
  // مجرى استماع SSE للخادم غير مستخدم في الوضع عديم الحالة — النقل يرد برسالة مناسبة
  return handleWithServer(request);
}

export async function DELETE(request: Request) {
  // إنهاء الجلسة يُمرَّر للنقل (لا جلسات فعلية في الوضع عديم الحالة)
  return handleWithServer(request);
}

import { dbHealthy } from "@/lib/turso";
import { modelHealthList } from "@/lib/models";
import { mergerHealth } from "@/lib/merger";

export const runtime = "nodejs";

export async function GET() {
  const ok = await dbHealthy();
  const merger = await mergerHealth();
  return Response.json({
    ok,
    database: ok ? "turso-connected" : "turso-error",
    mcpEndpoint: "/mcp",
    models: modelHealthList(),
    merger,
    authRequired: Boolean(process.env.MCP_ACCESS_TOKEN?.trim()),
  });
}

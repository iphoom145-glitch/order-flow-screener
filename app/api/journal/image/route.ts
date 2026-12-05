// A trade's chart snapshot: GET /api/journal/image?name=<id>.png (see lib/journal/store).

import { journalDir, readImage } from "@/lib/journal/store";

export async function GET(request: Request) {
  const dir = journalDir();
  if (!dir) return new Response("journal not configured", { status: 404 });
  const name = new URL(request.url).searchParams.get("name") ?? "";
  const bytes = await readImage(dir, name);
  if (!bytes) return new Response("not found", { status: 404 });
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
}

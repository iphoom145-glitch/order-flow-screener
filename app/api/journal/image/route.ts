// A trade's chart snapshot: GET /api/journal/image?name=<id>.png (see lib/journal/store).

import { journalDir, readImage } from "@/lib/journal/store";

export async function GET(request: Request) {
  // Read the request before anything else. A GET handler that returns without
  // touching the request is prerendered at build time, where
  // ORDERFLOW_JOURNAL_DIR is not set, and would answer every image with that 404.
  const name = new URL(request.url).searchParams.get("name") ?? "";
  const dir = journalDir();
  if (!dir) return new Response("journal not configured", { status: 404 });
  const bytes = await readImage(dir, name);
  if (!bytes) return new Response("not found", { status: 404 });
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
}

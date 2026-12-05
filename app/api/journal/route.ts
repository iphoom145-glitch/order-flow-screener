// The trading journal (see lib/journal).
//
//   GET    /api/journal               → { available: true, trades }   newest entry first
//   POST   /api/journal  { trade, image? }   → { trade }   add or update; image is a PNG data URL
//   DELETE /api/journal?id=<id>       → { deleted: true }
//   → { available: false }   when ORDERFLOW_JOURNAL_DIR is not set
//
// The folder comes from ORDERFLOW_JOURNAL_DIR; ids and file names are
// checked, so a request can never choose which file is written.

import { deleteTrade, journalDir, pngFromDataUrl, readTrades, saveTrade } from "@/lib/journal/store";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 10 * 1024 * 1024;

const fail = (status: number, error: string) => Response.json({ available: true, error }, { status, headers: NO_STORE });

export async function GET() {
  const dir = journalDir();
  if (!dir) return Response.json({ available: false }, { headers: NO_STORE });
  try {
    const trades = (await readTrades(dir)).sort((a, b) => b.entryTime - a.entryTime || b.createdAt - a.createdAt);
    return Response.json({ available: true, trades }, { headers: NO_STORE });
  } catch (error) {
    return fail(500, error instanceof Error ? error.message : String(error));
  }
}

export async function POST(request: Request) {
  const dir = journalDir();
  if (!dir) return Response.json({ available: false }, { headers: NO_STORE });
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return fail(413, "too large");
  let body: { trade?: unknown; image?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body is not JSON");
  }
  const image = body.image == null ? null : pngFromDataUrl(body.image);
  if (body.image != null && !image) return fail(400, "image must be a PNG data URL under 6 MB");
  try {
    const saved = await saveTrade(dir, body.trade, image);
    if ("error" in saved) return fail(400, saved.error);
    return Response.json({ available: true, trade: saved }, { headers: NO_STORE });
  } catch (error) {
    return fail(500, error instanceof Error ? error.message : String(error));
  }
}

export async function DELETE(request: Request) {
  const dir = journalDir();
  if (!dir) return Response.json({ available: false }, { headers: NO_STORE });
  const id = new URL(request.url).searchParams.get("id") ?? "";
  try {
    const deleted = await deleteTrade(dir, id);
    return deleted ? Response.json({ available: true, deleted: true }, { headers: NO_STORE }) : fail(404, "no such trade");
  } catch (error) {
    return fail(500, error instanceof Error ? error.message : String(error));
  }
}

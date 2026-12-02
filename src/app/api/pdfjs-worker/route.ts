import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

export const runtime = "nodejs";

const require = createRequire(import.meta.url);
const pdfWorkerPath = require.resolve("pdfjs-dist/build/pdf.worker.min.mjs");

export async function GET() {
  const worker = await readFile(pdfWorkerPath);
  return new Response(worker, {
    headers: {
      "Cache-Control": "public, max-age=3600",
      "Content-Type": "text/javascript; charset=utf-8",
    },
  });
}

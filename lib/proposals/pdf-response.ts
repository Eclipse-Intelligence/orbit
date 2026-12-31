export function pdfResponse(file: { data: Uint8Array; filename: string }) {
  return new Response(new Blob([new Uint8Array(file.data)]).stream(), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="${file.filename.replace(/"/g, "")}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  });
}

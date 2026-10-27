// Builds tiny PDFs for the text-extraction tests. The Chinese word is mapped
// through an embedded ToUnicode CMap, not a system font and not textbook text.

export const TEXT_WORD = "青石记录";

const WORD = [
  ["01", "9752"],
  ["02", "77F3"],
  ["03", "8BB0"],
  ["04", "5F55"],
];

function buildPdf(objects) {
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const start = Buffer.byteLength(body);
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer);
}

function toUnicodeStream() {
  const rows = WORD.map(([code, unicode]) => `<${code}> <${unicode}>`).join("\n");
  const stream = `${WORD.length} beginbfchar\n${rows}\nendbfchar\n`;
  return `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\n`;
}

function fontObject(fontId, unicodeId) {
  const names = WORD.map((_, index) => `/g${index + 1}`).join(" ");
  const widths = WORD.map(() => "600").join(" ");
  return `${fontId} 0 obj\n<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << >> /Encoding << /Type /Encoding /Differences [1 ${names}] >> /FirstChar 1 /LastChar ${WORD.length} /Widths [${widths}] /ToUnicode ${unicodeId} 0 R >>\nendobj\n`;
}

export function textPdf(pageCount = 1) {
  const count = pageCount < 1 ? 1 : pageCount;
  const fontId = 3 + count * 2;
  const unicodeId = fontId + 1;
  const kids = [];
  const objects = ["1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"];
  for (let index = 0; index < count; index += 1) {
    const pageId = 3 + index * 2;
    const contentId = pageId + 1;
    kids.push(`${pageId} 0 R`);
    const stream = "0.93 0.93 0.91 rg\n40 80 160 40 re\nf\nBT /F1 12 Tf 48 96 Td <01020304> Tj ET\n";
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>\nendobj\n`,
    );
    objects.push(`${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`);
  }
  objects.splice(1, 0, `2 0 obj\n<< /Type /Pages /Count ${count} /Kids [${kids.join(" ")}] >>\nendobj\n`);
  objects.push(fontObject(fontId, unicodeId), `${unicodeId} 0 obj\n${toUnicodeStream()}endobj\n`);
  return buildPdf(objects);
}

export function scannedPdf() {
  const stream = "0.2 0.2 0.2 rg\n40 40 80 80 re\nf\n";
  return buildPdf([
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`,
  ]);
}

export function brokenPdf() {
  return Buffer.from("%PDF-1.4\nbroken\n");
}

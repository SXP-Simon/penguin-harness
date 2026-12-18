// Restricted, text-only PDF writer. STSong-Light is a standard non-embedded
// Simplified Chinese font. The reader needs a CJK substitute and the Adobe GB1
// CMap. For other characters (or readers without CJK support), offer TXT.
const columns = 80,
  rows = 36,
  maxPages = 32;
const supported =
  /^[\x20-\x7E\u4E00-\u9FA5\uFF01-\uFF5E\u3000、。〈〉《》「」『』【】〔〕“”‘’—…×±°￥]+$/u;

function layout(text: string) {
  if (
    typeof text !== "string" ||
    text.length > 65536 ||
    !text.trim() ||
    Buffer.byteLength(text) > 65536
  )
    throw Error("invalid_artifact_report");
  const lines: string[] = [];
  function emit(s: string) {
    if (lines.length >= rows * maxPages) throw Error("report_pdf_page_limit");
    lines.push(s);
  }
  const paragraphs = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  if (paragraphs.at(-1) === "") paragraphs.pop();
  for (const paragraph of paragraphs) {
    if (paragraph && !supported.test(paragraph)) throw Error("report_pdf_unsupported_character");
    let line = "",
      width = 0;
    for (const c of paragraph) {
      const n = c.charCodeAt(0) < 128 ? 1 : 2;
      if (width + n > columns) {
        emit(line);
        line = "";
        width = 0;
      }
      line += c;
      width += n;
    }
    emit(line);
  }
  return lines;
}

function stream(body: string) {
  return "<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream";
}

// UTF-16BE codes in our Chinese text runs are already the Unicode values.
// Limit each range to one high byte and each section to 100 entries.
function unicodeMap(lines: string[]) {
  const bytes = new Set<number>();
  for (const line of lines)
    for (const c of line) if (c.charCodeAt(0) > 127) bytes.add(c.charCodeAt(0) >> 8);
  const ranges = Array.from(bytes)
    .sort((a, b) => a - b)
    .map((n) => {
      const h = n.toString(16).padStart(2, "0");
      return "<" + h + "00> <" + h + "ff> <" + h + "00>";
    });
  const map = [
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Report-UCS def /CMapType 2 def",
    "1 begincodespacerange <0000> <ffff> endcodespacerange",
  ];
  for (let i = 0; i < ranges.length; i += 100) {
    const group = ranges.slice(i, i + 100);
    map.push(group.length + " beginbfrange", ...group, "endbfrange");
  }
  map.push("endcmap CMapName currentdict /CMap defineresource pop end end");
  return stream(map.join("\n"));
}

function pageText(lines: string[]) {
  const commands = ["BT", "0.10 0.14 0.20 rg"];
  for (const [i, line] of lines.entries()) {
    if (!line) continue;
    commands.push("1 0 0 1 58 " + (776 - i * 20) + " Tm");
    // Courier at 10 pt is 6 pt per cell. STSong-Light at 12 pt uses two.
    // Only hexadecimal strings can carry user data into a content stream.
    for (const run of line.match(/[\x20-\x7e]+|[^\x20-\x7e]+/g) ?? []) {
      const latin = run.charCodeAt(0) < 128;
      const bytes = latin ? Buffer.from(run) : Buffer.from(run, "utf16le").swap16();
      commands.push((latin ? "/L 10" : "/C 12") + " Tf <" + bytes.toString("hex") + "> Tj");
    }
  }
  commands.push("ET");
  return stream(commands.join("\n"));
}

export async function renderPdf(text: string): Promise<Uint8Array> {
  const lines = layout(text);
  const children: string[] = [];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "", // Page tree filled after assigning object numbers.
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H " +
      "/DescendantFonts [5 0 R] /ToUnicode 7 0 R >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /DW 1000 " +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 6 0 R >>",
    "<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] " +
      "/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    unicodeMap(lines),
  ];
  for (let i = 0; i < lines.length; i += rows) {
    const id = objects.length + 1;
    children.push(id + " 0 R");
    objects.push(
      "<< /Type /Page /Parent 2 0 R /Contents " + (id + 1) + " 0 R >>",
      pageText(lines.slice(i, i + rows)),
    );
  }
  objects[1] =
    "<< /Type /Pages /MediaBox [0 0 595 842] /Count " +
    children.length +
    " /Kids [" +
    children.join(" ") +
    "] /Resources << /Font << /L 3 0 R /C 4 0 R >> >> >>";

  // All bytes in the file are ASCII, so lengths and xref offsets are exact.
  let file = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f \n"];
  for (const [i, object] of objects.entries()) {
    xref.push(String(file.length).padStart(10, "0") + " 00000 n \n");
    file += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  }
  const start = file.length;
  file +=
    "xref\n0 " +
    xref.length +
    "\n" +
    xref.join("") +
    "trailer\n<< /Size " +
    xref.length +
    " /Root 1 0 R >>\nstartxref\n" +
    start +
    "\n%%EOF\n";
  return Buffer.from(file, "ascii");
}

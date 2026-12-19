import { expect, test } from "vitest";
import { renderPdf } from "../src/report-pdf.js";

const pdf = async (text: string) => Buffer.from(await renderPdf(text)).toString("latin1");

// Read the emitted text operators without running or evaluating any PDF code.
function lines(file: string) {
  return Array.from(
    file.matchAll(/1 0 0 1 58 \d+ Tm\n((?:\/[CL] \d+ Tf <[a-f0-9]+> Tj\n)+)/g),
    (m) =>
      Array.from(m[1]!.matchAll(/\/([CL]) \d+ Tf <([a-f0-9]+)> Tj/g), ([, font, hex]) => {
        const bytes = Buffer.from(hex!, "hex");
        return font === "C" ? bytes.swap16().toString("utf16le") : bytes.toString("ascii");
      }).join(""),
  );
}

test("CJK report has selectable text, Unicode mappings, and exact object and stream offsets", async () => {
  const rows = Array.from(
    { length: 39 },
    (_, i) => "第" + (i + 1) + "行：测试金额￥1,000.00（已核对）",
  );
  const file = await pdf(rows.join("\r\n"));
  expect(file).toMatch(/^%PDF-1\.7\n/);
  expect(file).toContain("/Encoding /UniGB-UCS2-H");
  expect(file).toContain("/ToUnicode 7 0 R");
  expect(file).toContain("<6d00> <6dff> <6d00>");
  expect(file).toContain("/Count 2 ");
  expect(lines(file)).toEqual(rows);
  const start = Number(file.match(/startxref\n(\d+)\n%%EOF\n$/)?.[1]);
  expect(file.slice(start, start + 5)).toBe("xref\n");
  const entries = [...file.slice(start).matchAll(/(\d{10}) 00000 n /g)];
  expect(entries).toHaveLength(11);
  for (const [i, m] of entries.entries())
    expect(file.slice(Number(m[1])).startsWith(i + 1 + " 0 obj\n")).toBe(true);
  const streams = [...file.matchAll(/\/Length (\d+) >>\nstream\n(.*?)\nendstream/gs)];
  expect(streams).toHaveLength(3);
  for (const m of streams) expect(m[2]?.length).toBe(Number(m[1]));
});

test("plain text cannot inject operators, links, external resources, paths or annotations", async () => {
  const poison = [
    ") Tj ET endstream endobj /OpenAction /JavaScript /JS (alert())",
    "/Launch /URI (https://example.invalid) /Annots /EmbeddedFile",
    "C:\\local\\file.txt /Filespec /GoToR /Action /AA %EOF <script>",
  ];
  const file = await pdf(poison.join("\n"));
  expect(lines(file)).toEqual(poison);
  expect(file).not.toMatch(
    /OpenAction|JavaScript|Launch|URI|Annots|EmbeddedFile|Filespec|GoToR|<script>|https:|local/,
  );
});

test("wraps with one ASCII or two CJK cells, without clipping or adding a trailing blank page", async () => {
  const first = "中".repeat(39) + "AB";
  expect(lines(await pdf(first + "文\nA\tB"))).toEqual([first, "文", "A    B"]);
  expect(lines(await pdf("x".repeat(81)))).toEqual(["x".repeat(80), "x"]);
  expect(await pdf("中\n".repeat(36))).toContain("/Count 1 ");
  expect(await pdf("中\n".repeat(36 * 32))).toContain("/Count 32 ");
  await expect(pdf("中\n".repeat(36 * 32 + 1))).rejects.toThrow("report_pdf_page_limit");
  await expect(pdf("x".repeat(65537))).rejects.toThrow("invalid_artifact_report");
  await expect(pdf("汉".repeat(22000))).rejects.toThrow("invalid_artifact_report");
});

test("unsupported glyphs, controls and malformed UTF-16 fail without silently dropping text", async () => {
  for (const unsafe of ["😊", "·", "é", "\u202e", "\0", "\ud800", "\u9fa6", "\b"])
    await expect(pdf("原文" + unsafe)).rejects.toThrow("report_pdf_unsupported_character");
  await expect(pdf("\n\t")).rejects.toThrow("invalid_artifact_report");
});

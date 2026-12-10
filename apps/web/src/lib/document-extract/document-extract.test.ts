import { deflateRawSync } from "node:zlib";

import { splitKnowledgeText } from "../../../../../packages/db/src/knowledge-chunking";
import { describe, expect, it } from "vitest";

import { documentFormatFor, extractDocument } from "./index";
import { rtfToText } from "./text-formats";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Writes a deflate ZIP; `lieAboutSize` declares a smaller uncompressed size. */
function zip(files: Record<string, string>, lieAboutSize = false): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = encoder.encode(text);
    const compressed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    const size = lieAboutSize ? 10 : data.byteLength;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.byteLength + compressed.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

const text = (value: string) => new TextEncoder().encode(value);

function xlsx(): Uint8Array {
  return zip({
    "xl/workbook.xml":
      '<workbook><sheets><sheet name="Penjualan" sheetId="1" r:id="rId1"/><sheet name="Catatan" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    "xl/sharedStrings.xml":
      "<sst><si><t>Kota</t></si><si><t>Tanggal</t></si><si><t>Harga</t></si><si><r><t>Sura</t></r><r><t>baya</t></r></si><si><t>A &amp; B</t></si></sst>",
    "xl/styles.xml":
      '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="1"><v>45658</v></c><c r="C2"><v>1500.5</v></c></row>' +
      '<row r="4"><c r="A4" t="inlineStr"><is><t>Malang</t></is></c><c r="C4"><v>2500</v></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>4</v></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
  });
}

describe("document extraction", () => {
  it("routes formats by extension and rejects legacy binaries with guidance", () => {
    expect(documentFormatFor("data.xlsx", "")).toBe("xlsx");
    expect(documentFormatFor("laporan.DOCX", "")).toBe("docx");
    expect(documentFormatFor("x.bin", "text/csv")).toBe("csv");
    expect(documentFormatFor("catatan.md", "text/markdown")).toBeNull();
    expect(() => documentFormatFor("lama.xls", "")).toThrow(/\.xlsx/u);
  });

  it("reads xlsx shared strings, inline strings, dates and several sheets", () => {
    const result = extractDocument({
      name: "penjualan.xlsx",
      format: "xlsx",
      bytes: xlsx(),
    });
    expect(result.content).toContain("## Sheet: Penjualan");
    expect(result.content).toContain("| Kota | Tanggal | Harga |");
    expect(result.content).toContain("| Surabaya | 2025-01-01 | 1500.5 |");
    expect(result.content).toContain("| Malang |  | 2500 |");
    expect(result.content).toContain("## Sheet: Catatan");
    expect(result.content).toContain("A & B");
    expect(result.content).toMatch(
      /Harga \| 2 \| angka \| min 1\.500,5, maks 2\.500/u,
    );
    expect(result.metadata).toMatchObject({
      originalFormat: "xlsx",
      sheets: [
        { name: "Penjualan", dataRows: 2, includedRows: 2 },
        { name: "Catatan" },
      ],
    });
  });

  it("summarizes large CSV files, keeps statistics for every row and fits the limit", () => {
    const rows = ["id;kota;nilai"];
    for (let index = 1; index <= 30_000; index += 1) {
      rows.push(`${index};"Kota ${index % 7}";${index * 2}`);
    }
    const result = extractDocument({
      name: "besar.csv",
      format: "csv",
      bytes: text(rows.join("\r\n")),
    });
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(98_304);
    expect(result.content).toContain("30.000 baris data");
    expect(result.content).toContain(
      "Statistik dihitung dari 19.999 baris pertama",
    );
    expect(result.content).toMatch(
      /Baris data yang dimasukkan di bawah: 1 sampai [\d.]+ dari 30\.000/u,
    );
    const chunks = splitKnowledgeText(result.content);
    const tableChunks = chunks.filter((chunk) =>
      chunk.content.includes("| 500 |"),
    );
    expect(tableChunks.length).toBeGreaterThan(0);
    // Every table chunk repeats the header so it stays readable on its own.
    for (const chunk of chunks.filter((item) =>
      /^\| \d+ \|/mu.test(item.content),
    )) {
      expect(chunk.content).toContain("| id | kota | nilai |");
    }
  });

  it("parses quoted CSV fields with delimiters and newlines", () => {
    const result = extractDocument({
      name: "kutip.csv",
      format: "csv",
      bytes: text('nama,catatan\n"Budi","halo, ""dunia""\nbaris dua"\n'),
    });
    expect(result.content).toContain('| Budi | halo, "dunia" baris dua |');
  });

  it("converts docx headings, lists, tables and footnotes", () => {
    const bytes = zip({
      "word/styles.xml":
        '<w:styles><w:style w:styleId="Judul1"><w:name w:val="heading 1"/></w:style></w:styles>',
      "word/document.xml":
        '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Judul1"/></w:pPr><w:r><w:t>Pendahuluan</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Teks </w:t></w:r><w:r><w:t>biasa.</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Poin satu</w:t></w:r></w:p>' +
        "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nama</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Nilai</w:t></w:r></w:p></w:tc></w:tr>" +
        "<w:tr><w:tc><w:p><w:r><w:t>Ani</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>90</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
        "</w:body></w:document>",
      "word/footnotes.xml":
        '<w:footnotes><w:footnote w:type="separator" w:id="-1"><w:p/></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Sumber data.</w:t></w:r></w:p></w:footnote></w:footnotes>',
    });
    const result = extractDocument({
      name: "laporan.docx",
      format: "docx",
      bytes,
    });
    expect(result.content).toBe(
      "# laporan\n\n# Pendahuluan\n\nTeks biasa.\n\n- Poin satu\n\n| Nama | Nilai |\n| --- | --- |\n| Ani | 90 |\n\n## Catatan kaki\n\n1. Sumber data.",
    );
  });

  it("converts pptx slides in presentation order with speaker notes", () => {
    const bytes = zip({
      "ppt/presentation.xml":
        '<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        "<p:sld><a:p><a:r><a:t>Penutup</a:t></a:r></a:p></p:sld>",
      "ppt/slides/slide2.xml":
        "<p:sld><a:p><a:r><a:t>Pembuka</a:t></a:r></a:p><a:p><a:r><a:t>Isi slide</a:t></a:r></a:p></p:sld>",
      "ppt/slides/_rels/slide2.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide1.xml":
        "<p:notes><a:p><a:r><a:t>Sapa audiens</a:t></a:r></a:p></p:notes>",
    });
    const result = extractDocument({
      name: "deck.pptx",
      format: "pptx",
      bytes,
    });
    expect(result.content).toBe(
      "# deck\n\n## Slide 1: Pembuka\n\nIsi slide\n\nCatatan pembicara: Sapa audiens\n\n## Slide 2: Penutup",
    );
  });

  it("reads OpenDocument text and spreadsheets", () => {
    const odt = zip({
      "content.xml":
        '<office:document-content><office:body><office:text><text:h text:outline-level="2">Bab</text:h><text:p>Isi<text:s text:c="2"/>paragraf</text:p></office:text></office:body></office:document-content>',
    });
    expect(
      extractDocument({ name: "a.odt", format: "odt", bytes: odt }).content,
    ).toBe("# a\n\n## Bab\n\nIsi  paragraf");
    const ods = zip({
      "content.xml":
        '<office:spreadsheet><table:table table:name="Data"><table:table-row><table:table-cell><text:p>Nama</text:p></table:table-cell><table:table-cell><text:p>Skor</text:p></table:table-cell></table:table-row>' +
        '<table:table-row table:number-rows-repeated="2"><table:table-cell><text:p>Ani</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="7.5"><text:p>7,5</text:p></table:table-cell></table:table-row>' +
        '<table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table></office:spreadsheet>',
    });
    const sheet = extractDocument({ name: "b.ods", format: "ods", bytes: ods });
    expect(sheet.content).toContain("| Ani | 7.5 |");
    expect(sheet.metadata).toMatchObject({
      sheets: [{ name: "Data", dataRows: 2 }],
    });
  });

  it("converts HTML, RTF and minified JSON to readable text", () => {
    expect(
      extractDocument({
        name: "a.html",
        format: "html",
        bytes: text(
          "<html><head><style>x{}</style></head><body><h2>Judul</h2><p>Satu &amp; dua</p><ul><li>a</li></ul><script>bad()</script></body></html>",
        ),
      }).content,
    ).toBe("## Judul\n\nSatu & dua\n\n- a");
    expect(
      rtfToText(
        "{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Halo\\par Caf\\'e9 \\u8364?\\tab x}",
      ),
    ).toBe("Halo\nCafé €\tx");
    expect(
      extractDocument({
        name: "a.json",
        format: "json",
        bytes: text('{"a":[1,2]}'),
      }).content,
    ).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
  });

  it("rejects corrupt archives and entries larger than declared (zip bomb guard)", () => {
    expect(() =>
      extractDocument({
        name: "x.docx",
        format: "docx",
        bytes: text("bukan zip"),
      }),
    ).toThrow(/tidak valid/u);
    const bomb = zip(
      { "word/document.xml": "<w:body>" + "a".repeat(100_000) + "</w:body>" },
      true,
    );
    expect(() =>
      extractDocument({ name: "bom.docx", format: "docx", bytes: bomb }),
    ).toThrow(/rusak|tidak didukung/u);
  });

  it("reports a clear error when extracted document text is too large", () => {
    const paragraphs = Array.from(
      { length: 4_000 },
      (_, index) =>
        `<w:p><w:r><w:t>Paragraf panjang nomor ${index} untuk menguji batas.</w:t></w:r></w:p>`,
    ).join("");
    const bytes = zip({
      "word/document.xml": `<w:document><w:body>${paragraphs}</w:body></w:document>`,
    });
    expect(() =>
      extractDocument({ name: "besar.docx", format: "docx", bytes }),
    ).toThrow(/Pecah dokumen/u);
  });
});

"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Minus, Plus, X } from "lucide-react";
import { WorkspaceMessage, CodeBlock } from "./workspace-message";
import { Button } from "./ui/button";
import type { PDFDocumentProxy } from "pdfjs-dist";

type Source = {
  id: string;
  displayName: string;
  contentType: string;
  version: number;
  chunks: { content: string }[];
};
type View = { file: Blob; url: string; text: string };
const formats: Record<string, string> = {
  pdf: "pdf",
  docx: "word",
  md: "markdown",
  markdown: "markdown",
  tex: "math",
  csv: "table",
  tsv: "table",
  json: "json",
  py: "python",
  js: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  java: "java",
  cpp: "cpp",
  sh: "bash",
  css: "css",
  sql: "sql",
  htm: "html",
  html: "html",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  xlsm: "extract",
  xlsx: "extract",
  ods: "extract",
  docm: "extract",
  pptx: "extract",
  odt: "extract",
  odp: "extract",
  epub: "extract",
  rtf: "extract",
};
function readerKind(source: Source) {
  if (source.contentType === "application/pdf") return "pdf";
  if (
    source.contentType === "text/markdown" ||
    /^readme$/iu.test(source.displayName)
  )
    return "markdown";
  const ext = source.displayName.split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(formats, ext) ? formats[ext]! : "text";
}
function Pdf({
  file,
  zoom,
  plain,
}: {
  file: Blob;
  zoom: number;
  plain: boolean;
}) {
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [text, setText] = useState("");
  useEffect(() => {
    let live = true,
      dispose = () => {};
    void (async () => {
      const pdf = await import("pdfjs-dist");
      // A relative asset URL keeps the worker bundled even though the server
      // loads pdfjs-dist as an external ESM package for document extraction.
      pdf.GlobalWorkerOptions.workerSrc = new URL(
        "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
      const data = await file.arrayBuffer();
      if (!live) return;
      const task = pdf.getDocument({ data });
      dispose = () => void task.destroy();
      const loaded = await task.promise;
      if (live) setDoc(loaded);
    })().catch(() => {
      if (live) setError(true);
    });
    return () => {
      live = false;
      dispose();
    };
  }, [file]);
  useEffect(() => {
    if (!doc) return;
    let live = true,
      cancel = () => {};
    void doc
      .getPage(page)
      .then(async (sheet) => {
        if (!live) return;
        if (plain) {
          const content = await sheet.getTextContent();
          if (live)
            setText(
              content.items
                .map((item) =>
                  "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
                )
                .join("")
                .trim() || "Halaman ini tidak memiliki lapisan teks.",
            );
          return;
        }
        const el = canvas.current;
        if (!el) return;
        const base = sheet.getViewport({ scale: 1 });
        const viewport = sheet.getViewport({
          scale: Math.min(
            2 * zoom,
            Math.sqrt(10000000 / (base.width * base.height)),
          ),
        });
        el.width = Math.ceil(viewport.width);
        el.height = Math.ceil(viewport.height);
        const task = sheet.render({ canvas: el, viewport });
        cancel = () => task.cancel();
        await task.promise;
      })
      .catch(() => {
        if (live) setError(true);
      });
    return () => {
      live = false;
      cancel();
    };
  }, [doc, page, zoom, plain]);
  if (error)
    return (
      <p role="alert">
        PDF tidak dapat ditampilkan. Unduh file untuk membukanya.
      </p>
    );
  if (!doc) return <p role="status">Membaca PDF</p>;
  return (
    <>
      <div className="reader-tools">
        <Button
          type="button"
          disabled={page <= 1}
          onClick={() => setPage(page - 1)}
        >
          Sebelumnya
        </Button>
        <span>
          {page} / {doc.numPages}
        </span>
        <Button
          type="button"
          disabled={page >= doc.numPages}
          onClick={() => setPage(page + 1)}
        >
          Berikutnya
        </Button>
      </div>
      {plain ? (
        <pre>{text}</pre>
      ) : (
        <canvas
          key={page}
          ref={canvas}
          aria-label={"Halaman " + page}
          style={{ width: 100 * zoom + "%", maxWidth: "none" }}
        />
      )}
    </>
  );
}
function Word({
  file,
  zoom,
  plain,
}: {
  file: Blob;
  zoom: number;
  plain: boolean;
}) {
  const [content, setContent] = useState<{ html: string; text: string }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void import("docx-preview")
      .then(async (mod) => {
        if (!active) return;
        const root = document.implementation.createHTMLDocument().createElement("div");
        await mod.renderAsync(file, root, undefined, {
          renderAltChunks: false,
          useBase64URL: true,
          ignoreFonts: true,
        });
        root
          .querySelectorAll("script,iframe,object,embed,link,meta,base")
          .forEach((n) => n.remove());
        root.querySelectorAll("a").forEach((a) => a.removeAttribute("href"));
        if (active)
          setContent({
            html: root.innerHTML,
            text: Array.from(
              root.querySelectorAll("p"),
              (n) => n.textContent,
            ).join("\n"),
          });
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [file]);
  if (failed)
    return (
      <p role="alert">
        Dokumen tidak dapat ditampilkan. Unduh file untuk membukanya.
      </p>
    );
  if (!content) return <p role="status">Membaca dokumen Word</p>;
  if (plain) return <pre>{content.text}</pre>;
  return (
    <iframe
      title="Halaman Word"
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>body{margin:0;zoom:${zoom}}.docx-wrapper{align-items:safe center!important}</style>${content.html}`}
    />
  );
}
function Table({ text }: { text: string }) {
  const [rows, setRows] = useState<string[][]>([]);
  const [start, setStart] = useState(0);
  useEffect(() => {
    let active = true;
    void import("papaparse").then((m) => {
      if (active)
        setRows(m.default.parse<string[]>(text, { skipEmptyLines: true }).data);
    });
    return () => {
      active = false;
    };
  }, [text]);
  return (
    <>
      {rows.length > 101 && (
        <div className="reader-tools">
          <button disabled={!start} onClick={() => setStart(start - 100)}>
            Sebelumnya
          </button>
          {start + 1} sampai {Math.min(rows.length - 1, start + 100)}
          <button
            disabled={rows.length <= start + 101}
            onClick={() => setStart(start + 100)}
          >
            Berikutnya
          </button>
        </div>
      )}
      <table>
        <thead>
          <tr>
            {rows[0]?.map((v, j) => (
              <th key={j}>{v}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(start + 1, start + 101).map((row, i) => (
            <tr key={i}>
              {row.map((v, j) => (
                <td key={j}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
function DocumentBody({
  kind,
  view,
  alternate,
  zoom,
}: {
  kind: string;
  view: View;
  alternate: boolean;
  zoom: number;
}) {
  if (kind === "pdf")
    return <Pdf file={view.file} plain={alternate} zoom={zoom} />;
  if (kind === "word")
    return <Word file={view.file} plain={alternate} zoom={zoom} />;
  const text = view.text;
  if (kind === "text" ? alternate : !alternate && kind === "markdown")
    return <WorkspaceMessage content={text} />;
  if (alternate || kind === "text" || kind === "extract")
    return <pre>{text}</pre>;
  if (kind === "table") return <Table text={text} />;
  if (kind === "math")
    return (
      <WorkspaceMessage
        content={
          text.includes("$") || text.includes("\\[")
            ? text
            : "$$\n" + text + "\n$$"
        }
      />
    );
  if (kind === "json") {
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* Keep malformed JSON readable. */
    }
    return <CodeBlock language="json" code={pretty} />;
  }
  return <CodeBlock code={text} language={kind} />;
}
export default function SourceReader({
  source,
  projectId,
  onClose,
}: {
  source: Source;
  projectId: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<View>();
  const [error, setError] = useState(false);
  const [alternate, setAlternate] = useState(false);
  const [zoom, setZoom] = useState(1);
  const kind = readerKind(source);
  const preview = useMemo(
    () => source.chunks.map((c) => c.content).join("\n\n"),
    [source],
  );
  useEffect(() => {
    ref.current?.showModal();
    const ctrl = new AbortController();
    let url = "";
    void (async () => {
      const res = await fetch(
        "/api/projects/" +
          encodeURIComponent(projectId) +
          "/knowledge/sources/" +
          encodeURIComponent(source.id) +
          "?original=" +
          source.version,
        { signal: ctrl.signal, cache: "no-store" },
      );
      if (!res.ok) throw Error();
      const file = await res.blob();
      const text =
        kind === "pdf" || kind === "word"
          ? ""
          : kind === "extract"
            ? preview
            : await file.text();
      if (ctrl.signal.aborted) return;
      url = URL.createObjectURL(file);
      setView({ file, text, url });
    })().catch(() => {
      if (!ctrl.signal.aborted) setError(true);
    });
    return () => {
      ctrl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [projectId, source.id, source.version, kind, preview]);
  return (
    <dialog
      className="reader-dialog"
      ref={ref}
      onClose={onClose}
      aria-label="Pembaca dokumen"
    >
      <div className="reader-tools">
        <strong>{source.displayName}</strong>
        {view && (
          <a
            download={source.displayName}
            href={view.url}
            aria-label="Unduh dokumen asli"
          >
            <Download size={18} />
          </a>
        )}
        <button aria-label="Tutup dokumen" onClick={() => ref.current?.close()}>
          <X size={20} />
        </button>
      </div>
      {view && (
        <div className="reader-tools">
          {kind !== "extract" && (
            <button
              aria-pressed={alternate}
              onClick={() => setAlternate(!alternate)}
            >
              {kind === "word" || kind === "pdf"
                ? "Mode baca"
                : kind === "text"
                  ? "Markdown"
                  : "Teks asli"}
            </button>
          )}
          <button
            aria-label="Perkecil"
            onClick={() => setZoom(Math.max(0.5, zoom - 0.25))}
          >
            <Minus size={16} />
          </button>
          <button onClick={() => setZoom(1)}>{zoom * 100}%</button>
          <button
            aria-label="Perbesar"
            onClick={() => setZoom(Math.min(3, zoom + 0.25))}
          >
            <Plus size={16} />
          </button>
        </div>
      )}
      <div className="reader-stage" style={{ fontSize: zoom + "rem" }}>
        {error || kind === "extract" ? (
          <p>Hanya cuplikan tersedia untuk dokumen ini.</p>
        ) : null}
        {error ? (
          <pre>{preview}</pre>
        ) : view ? (
          <DocumentBody
            kind={kind}
            view={view}
            zoom={zoom}
            alternate={alternate}
          />
        ) : (
          <p role="status">Mengambil dokumen</p>
        )}
      </div>
    </dialog>
  );
}

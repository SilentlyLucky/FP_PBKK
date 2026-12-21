"use client";

import { Check, Copy } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { createElement, useId, useState, type ReactNode } from "react";

import {
  parseMermaidFlowchart,
  type FlowchartNode,
  type MermaidFlowchart,
} from "@/lib/workspace-mermaid";

import styles from "./workspace-message.module.css";

import dynamic from "next/dynamic";
const Formula = dynamic(() => import("./formula"));
const Highlight = dynamic(() => import("./highlight"));

function MathExpression({
  expression,
  display = false,
}: {
  expression: string;
  display?: boolean;
}) {
  return (
    <span className={display ? styles.displayMath : styles.inlineMath}>
      <Formula expression={expression} display={display} />
    </span>
  );
}

function safeHref(value: string): string | null {
  const candidate = value.trim();
  if (/^(?:https?:\/\/|mailto:)/iu.test(candidate)) return candidate;
  if (/^\/(?!\/)/u.test(candidate)) return candidate;
  return null;
}

const inlinePattern =
  /(`[^`]+`|\\\([\s\S]+?\\\)|\$\$[^$\n]+\$\$|\$[^$\n]+\$|\\boxed\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|\[[^\]]+\]\([^\s)]+\)|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|(?<!\*)\*[^*]+\*(?!\*)|(?<!_)_[^_]+_(?!_))/gu;

function renderInline(value: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let tokenIndex = 0;
  // A fresh regex per call: renderInline recurses for bold and italic, and a
  // shared global regex would reset lastIndex and loop forever.
  const pattern = new RegExp(inlinePattern.source, inlinePattern.flags);
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > cursor) nodes.push(value.slice(cursor, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${tokenIndex++}`;
    if (token.startsWith("`")) {
      nodes.push(
        <code className={styles.inlineCode} key={key}>
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("\\boxed{")) {
      // Model sering menulis \boxed{...} tanpa tanda dolar.
      nodes.push(<MathExpression key={key} expression={token} />);
    } else if (token.startsWith("\\(") && token.endsWith("\\)")) {
      nodes.push(<MathExpression key={key} expression={token.slice(2, -2)} />);
    } else if (token.startsWith("$$") && token.endsWith("$$")) {
      nodes.push(
        <MathExpression key={key} display expression={token.slice(2, -2)} />,
      );
    } else if (token.startsWith("$") && token.endsWith("$")) {
      nodes.push(<MathExpression key={key} expression={token.slice(1, -1)} />);
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(token);
      const href = link ? safeHref(link[2] ?? "") : null;
      if (!link || !href) {
        nodes.push(token);
      } else {
        const external = /^https?:/iu.test(href);
        nodes.push(
          <a
            key={key}
            href={href}
            {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
          >
            {renderInline(link[1] ?? "", `${key}-label`)}
          </a>,
        );
      }
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(
        <strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>,
      );
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={key}>{renderInline(token.slice(2, -2), key)}</del>);
    } else {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
    }
    cursor = match.index + token.length;
  }
  if (cursor < value.length) nodes.push(value.slice(cursor));
  return nodes;
}

export function CodeBlock({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const diagram =
    language.toLowerCase() === "mermaid" ? parseMermaidFlowchart(code) : null;

  async function copyCode() {
    if (await copyText(code)) {
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 1600);
    } else {
      setCopyState("failed");
      window.setTimeout(() => setCopyState("idle"), 2200);
    }
  }

  const label = /^[A-Za-z0-9_+#.-]{1,24}$/u.test(language) ? language : "kode";
  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHeader}>
        <span>{label}</span>
        <button
          type="button"
          onClick={() => void copyCode()}
          aria-label={`Salin ${label}`}
          title={copyState === "copied" ? "Kode tersalin" : "Salin kode"}
        >
          {copyState === "copied" ? (
            <Check aria-hidden="true" size={14} />
          ) : (
            <Copy aria-hidden="true" size={14} />
          )}
          {copyState === "copied"
            ? "Tersalin"
            : copyState === "failed"
              ? "Gagal"
              : "Salin"}
        </button>
      </div>
      {language.toLowerCase() === "mermaid" ? (
        diagram ? (
          <MermaidDiagram diagram={diagram} />
        ) : (
          <div className={styles.diagramFallback} role="status">
            Pratinjau hanya tersedia untuk diagram alur sederhana. Sintaks tetap
            bisa disalin di atas.
            <pre>
              <Highlight language={label} code={code} />
            </pre>
          </div>
        )
      ) : (
        <pre>
          <Highlight language={label} code={code} />
        </pre>
      )}
    </div>
  );
}

function wrapDiagramLabel(label: string): string[] {
  const words = label.split(/\s+/u).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && `${line} ${word}`.length > 22) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines.slice(0, 4) : [label];
}

function diagramNodeShape(node: FlowchartNode) {
  if (node.shape === "decision") {
    const halfWidth = 96;
    const halfHeight = 36;
    const centerX = node.x + 92;
    const centerY = node.y + 29;
    return (
      <polygon
        className={styles.diagramNodeShape}
        points={`${centerX},${centerY - halfHeight} ${centerX + halfWidth},${centerY} ${centerX},${centerY + halfHeight} ${centerX - halfWidth},${centerY}`}
      />
    );
  }
  return (
    <rect
      className={styles.diagramNodeShape}
      x={node.x}
      y={node.y}
      width={184}
      height={58}
      rx={node.shape === "rounded" ? 29 : 9}
    />
  );
}

function MermaidDiagram({ diagram }: { diagram: MermaidFlowchart }) {
  const markerId = `arrow-${useId().replace(/:/gu, "")}`;
  const nodesById = new Map(diagram.nodes.map((node) => [node.id, node]));
  return (
    <div className={styles.diagramScroll}>
      <svg
        className={styles.diagram}
        role="img"
        aria-label="Pratinjau diagram alur"
        viewBox={`0 0 ${diagram.width} ${diagram.height}`}
        width={diagram.width}
        height={diagram.height}
      >
        <title>Pratinjau diagram alur</title>
        <defs>
          <marker
            id={markerId}
            markerWidth="8"
            markerHeight="8"
            refX="7"
            refY="4"
            orient="auto"
            markerUnits="strokeWidth"
          >
            <path className={styles.diagramArrow} d="M0,0 L8,4 L0,8 z" />
          </marker>
        </defs>
        {diagram.edges.map((edge, index) => {
          const from = nodesById.get(edge.from);
          const to = nodesById.get(edge.to);
          if (!from || !to) return null;
          const startX = from.x + 92;
          const startY = from.y + 29;
          const endX = to.x + 92;
          const endY = to.y + 29;
          const path =
            diagram.direction === "TB"
              ? `M ${startX} ${startY + 29} C ${startX} ${(startY + endY) / 2}, ${endX} ${(startY + endY) / 2}, ${endX} ${endY - 29}`
              : `M ${startX + 92} ${startY} C ${(startX + endX) / 2} ${startY}, ${(startX + endX) / 2} ${endY}, ${endX - 92} ${endY}`;
          return (
            <g key={`edge-${index}`}>
              <path
                className={styles.diagramEdge}
                d={path}
                markerEnd={`url(#${markerId})`}
              />
              {edge.label ? (
                <text
                  className={styles.diagramEdgeLabel}
                  x={(startX + endX) / 2}
                  y={(startY + endY) / 2 - 5}
                  textAnchor="middle"
                >
                  {edge.label}
                </text>
              ) : null}
            </g>
          );
        })}
        {diagram.nodes.map((node) => {
          const lines = wrapDiagramLabel(node.label);
          const firstLineY = node.y + 29 - ((lines.length - 1) * 15) / 2 + 5;
          return (
            <g key={node.id}>
              {diagramNodeShape(node)}
              <text
                className={styles.diagramNodeLabel}
                x={node.x + 92}
                y={firstLineY}
                textAnchor="middle"
              >
                {lines.map((line, index) => (
                  <tspan
                    key={`${node.id}-${index}`}
                    x={node.x + 92}
                    dy={index ? 15 : 0}
                  >
                    {line}
                  </tspan>
                ))}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function isBullet(line: string): boolean {
  return /^\s*[-*+]\s+/u.test(line);
}

function isNumbered(line: string): boolean {
  return /^\s*\d+[.)]\s+/u.test(line);
}

function isHeading(line: string): boolean {
  return /^\s{0,3}#{1,6}\s/u.test(line);
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    /^\s*```/u.test(line) ||
    isHeading(line) ||
    /^\s*>/u.test(line) ||
    isBullet(line) ||
    isNumbered(line) ||
    /^\s*(?:\*\s*){3,}$|^\s*(?:-\s*){3,}$|^\s*(?:_\s*){3,}$/u.test(line) ||
    /^\s*\$\$/u.test(line) ||
    /^\s*\\\[/u.test(line) ||
    (index + 1 < lines.length &&
      line.includes("|") &&
      /^\s*\|?\s*:?-{3,}/u.test(lines[index + 1] ?? ""))
  );
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/gu, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function WorkspaceMessage({
  content,
  className,
}: {
  content: string;
  className?: string | undefined;
}) {
  const lines = content.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let blockKey = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = /^\s*```\s*([^\s`]*)\s*$/u.exec(line);
    if (fence) {
      const codeLines: string[] = [];
      const language = fence[1] ?? "";
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/u.test(lines[index] ?? "")) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push(
        <CodeBlock
          key={`block-${blockKey++}`}
          language={language}
          code={codeLines.join("\n")}
        />,
      );
      continue;
    }

    if (/^\s*\$\$\s*$/u.test(line) || /^\s*\\\[\s*$/u.test(line)) {
      const closing = /^\s*\$\$\s*$/u.test(line)
        ? /^\s*\$\$\s*$/u
        : /^\s*\\\]\s*$/u;
      const mathLines: string[] = [];
      index += 1;
      while (index < lines.length && !closing.test(lines[index] ?? "")) {
        mathLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push(
        <MathExpression
          key={`block-${blockKey++}`}
          display
          expression={mathLines.join(" ").trim()}
        />,
      );
      continue;
    }
    const inlineBlockMath = /^\s*\$\$([\s\S]+)\$\$\s*$/u.exec(line);
    if (inlineBlockMath) {
      blocks.push(
        <MathExpression
          key={`block-${blockKey++}`}
          display
          expression={inlineBlockMath[1] ?? ""}
        />,
      );
      index += 1;
      continue;
    }
    // Baris yang hanya berisi jawaban akhir \boxed{...} tampil sebagai kotak tengah.
    const boxedLine = /^\s*(\\boxed\{[^\n]*\})\s*[.。]?\s*$/u.exec(line);
    if (boxedLine) {
      blocks.push(
        <MathExpression
          key={`block-${blockKey++}`}
          display
          expression={boxedLine[1] ?? ""}
        />,
      );
      index += 1;
      continue;
    }
    const bracketMath = /^\s*\\\[([\s\S]+)\\\]\s*$/u.exec(line);
    if (bracketMath) {
      blocks.push(
        <MathExpression
          key={`block-${blockKey++}`}
          display
          expression={bracketMath[1] ?? ""}
        />,
      );
      index += 1;
      continue;
    }

    if (isHeading(line)) {
      const match = /^\s{0,3}(#{1,6})\s+(.*)$/u.exec(line);
      const level = match?.[1]?.length ?? 2;
      const Heading = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      blocks.push(
        createElement(
          Heading,
          { key: `block-${blockKey++}` },
          renderInline(match?.[2] ?? "", `heading-${blockKey}`),
        ),
      );
      index += 1;
      continue;
    }

    if (/^\s*(?:\*\s*){3,}$|^\s*(?:-\s*){3,}$|^\s*(?:_\s*){3,}$/u.test(line)) {
      blocks.push(<hr key={`block-${blockKey++}`} />);
      index += 1;
      continue;
    }

    if (/^\s*>/u.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>/u.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^\s*>\s?/u, ""));
        index += 1;
      }
      blocks.push(
        <blockquote key={`block-${blockKey++}`}>
          {renderInline(quoteLines.join(" "), `quote-${blockKey}`)}
        </blockquote>,
      );
      continue;
    }

    if (isBullet(line) || isNumbered(line)) {
      const numbered = isNumbered(line);
      const items: string[] = [];
      const start = numbered
        ? Number(/^\s*(\d+)/u.exec(line)?.[1] ?? 1)
        : undefined;
      while (
        index < lines.length &&
        (numbered
          ? isNumbered(lines[index] ?? "")
          : isBullet(lines[index] ?? ""))
      ) {
        items.push(
          (lines[index] ?? "").replace(
            numbered ? /^\s*\d+[.)]\s+/u : /^\s*[-*+]\s+/u,
            "",
          ),
        );
        index += 1;
      }
      const List = numbered ? "ol" : "ul";
      blocks.push(
        createElement(
          List,
          {
            key: `block-${blockKey++}`,
            ...(start && start !== 1 ? { start } : {}),
          },
          ...items.map((item, itemIndex) => (
            <li key={`item-${itemIndex}`}>
              {renderInline(item, `list-${blockKey}-${itemIndex}`)}
            </li>
          )),
        ),
      );
      continue;
    }

    if (
      line.includes("|") &&
      index + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}/u.test(lines[index + 1] ?? "")
    ) {
      const headers = splitTableRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? "").includes("|")) {
        rows.push(splitTableRow(lines[index] ?? ""));
        index += 1;
      }
      blocks.push(
        <div className={styles.tableScroll} key={`block-${blockKey++}`}>
          <table>
            <thead>
              <tr>
                {headers.map((cell, cellIndex) => (
                  <th scope="col" key={`head-${cellIndex}`}>
                    {renderInline(cell, `table-head-${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`row-${rowIndex}`}>
                  {headers.map((_, cellIndex) => (
                    <td key={`cell-${cellIndex}`}>
                      {renderInline(
                        row[cellIndex] ?? "",
                        `table-${rowIndex}-${cellIndex}`,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const paragraphLines = [line];
    index += 1;
    while (
      index < lines.length &&
      lines[index]?.trim() &&
      !isBlockStart(lines, index)
    ) {
      paragraphLines.push(lines[index] ?? "");
      index += 1;
    }
    blocks.push(
      <p key={`block-${blockKey++}`}>
        {renderInline(paragraphLines.join(" "), `paragraph-${blockKey}`)}
      </p>,
    );
  }

  return (
    <div className={`${styles.message}${className ? ` ${className}` : ""}`}>
      {blocks}
    </div>
  );
}

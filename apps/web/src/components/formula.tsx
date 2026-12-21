import katex from "katex";
import "katex/dist/katex.min.css";
import { useMemo } from "react";
export default function Formula({
  expression,
  display,
}: {
  expression: string;
  display: boolean;
}) {
  const markup = useMemo(() => {
    try {
      return katex.renderToString(expression, {
        // HTML untuk tampilan yang sama di semua peramban, MathML untuk pembaca layar.
        output: "htmlAndMathml",
        displayMode: display,
        trust: false,
        maxExpand: 500,
        maxSize: 10,
        throwOnError: true,
      });
    } catch {
      return null;
    }
  }, [expression, display]);
  return markup ? (
    <span dangerouslySetInnerHTML={{ __html: markup }} />
  ) : (
    <code title="Rumus tidak dapat ditampilkan, ini teks aslinya">
      {expression}
    </code>
  );
}

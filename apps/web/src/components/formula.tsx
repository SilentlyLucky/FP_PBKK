import katex from "katex";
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
        output: "mathml",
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
    <span
      aria-label={expression}
      role="math"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  ) : (
    <code>{expression}</code>
  );
}

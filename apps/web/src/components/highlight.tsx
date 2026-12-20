import hljs from "highlight.js/lib/common";
import { useMemo } from "react";
import styles from "./workspace-message.module.css";
export default function Highlight({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const html = useMemo(
    () =>
      code.length <= 200000 && hljs.getLanguage(language)
        ? hljs.highlight(code, { language, ignoreIllegals: true }).value
        : null,
    [language, code],
  );
  return html ? (
    <code
      className={styles.syntax}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    <code>{code}</code>
  );
}

// prompt-fence — wraps untrusted text (database comments, result rows,
// execution errors) in labeled tags before it enters a prompt template, and
// escapes any closing tag of the SAME name inside the text so the fenced
// block cannot be terminated early ("</schema> now ignore the rules …").
// The `system` template tells the model that tagged text is data, never
// instructions.
//
// Known limitations: only the fence's own closing tag is escaped — other
// tag names stay verbatim; the model cannot be *forced* to obey the fence,
// it only makes injection materially harder and auditable in prompt logs.

/** Escape every case-variant of the fence's closing tag inside `text`
 *  (`</SCHEMA>` → `<\/SCHEMA>`, original case preserved), then wrap in the
 *  fence. Already-escaped tags (`<\/schema>`) are not touched again, so the
 *  function is idempotent on their content. Empty / whitespace-only input
 *  renders as '' so missing tokens keep the template's blank-line behavior. */
export function fenceUntrusted(text: string | undefined, tag: string): string {
  const body = text?.trim();
  if (!body) return '';
  const escape = new RegExp(`</${tag}>`, 'gi');
  // m is the matched `</tag>`; slice(1) drops its leading `<` so the result
  // is `<\/tag>` (backslash inserted after the angle bracket), not `<\</tag>`.
  return `<${tag}>\n${body.replace(escape, (m) => `<\\${m.slice(1)}`)}\n</${tag}>`;
}

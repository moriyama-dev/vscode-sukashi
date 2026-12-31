// The HTML of the page inside the preview. The editor and the browser test
// build it from the same pieces; only the addresses and the security policy differ.

import type { Boot } from '../shared/protocol';
import { STRINGS, type StringKey } from '../shared/strings';
import body from '../viewer/body.html';

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** The page's text in one language. `translate` gets the English text and returns the same text in that language. */
export function viewerStrings(translate: (english: string) => string): Record<string, string> {
  const strings: Record<string, string> = {};
  for (const key of Object.keys(STRINGS) as StringKey[]) {
    strings[key] = translate(STRINGS[key]);
  }
  return strings;
}

export function renderPage(options: {
  scriptSrc: string;
  styleSrc: string;
  boot: Boot;
  lang: string;
  /** Content-Security-Policy, when the page runs inside the editor. */
  csp?: string;
  nonce?: string;
  /** Markup that goes before the page's own script (the browser test puts its stand-in for the editor here). */
  before?: string;
}): string {
  const nonce = options.nonce ? ` nonce="${escapeHtml(options.nonce)}"` : '';
  const csp = options.csp ? `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(options.csp)}">\n` : '';
  return `<!doctype html>
<html lang="${escapeHtml(options.lang)}">
<head>
<meta charset="utf-8">
${csp}<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sukashi</title>
<link rel="stylesheet" href="${escapeHtml(options.styleSrc)}">
</head>
<body data-boot="${escapeHtml(JSON.stringify(options.boot))}">
${body}
${options.before ?? ''}<script${nonce} src="${escapeHtml(options.scriptSrc)}"></script>
</body>
</html>
`;
}

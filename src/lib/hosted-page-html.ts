export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PAGE_TITLE = 200;

export class HostedPageError extends Error {
  constructor(public status: number, public code: string, message = code) {
    super(message);
  }
}

export function assertHtmlPage(bytes: Uint8Array): void {
  if (bytes.length > MAX_PAGE_BYTES) throw new HostedPageError(413, 'too_large');
  let html: string;
  try {
    html = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimStart();
  } catch {
    throw new HostedPageError(400, 'not_html', 'Send a UTF-8 HTML document.');
  }
  if (!html) throw new HostedPageError(400, 'empty');
  if (!/^(?:<!doctype\s+html|<html)(?=[\s>])/i.test(html) || html.includes('\0')) {
    throw new HostedPageError(400, 'not_html', 'Send a whole HTML document starting with <!doctype html> or <html>.');
  }
}

// Advisory only. The content policy, independent of these warnings, blocks network resources.
export function outsideReferences(html: string): string[] {
  const urls = new Set<string>();
  for (const [tag] of html.matchAll(/<[a-z][^<>]*>/gi)) {
    for (const [, attr, url] of tag.matchAll(/\s(src|href)\s*=\s*(?:["']\s*)?((?:https?:)?\/\/[^\s"'<>]+)/gi)) {
      if (attr.toLowerCase() === 'src' || /^<(link|script)\b/i.test(tag)) urls.add(url);
    }
  }
  for (const [, url] of html.matchAll(/(?:@import|url\()\s*(?:["']\s*)?((?:https?:)?\/\/[^\s"')<>]+)/gi)) urls.add(url);
  return [...urls];
}

// Card v1: the Work card of an issue description (docs/plan-to-issues.md, "The Work card"), read the
// way the description is displayed. The description is text any issue writer controls, so this file
// is pure and careful: a card is returned only when every field it carries is valid, and anything
// else is answered with field names from WORK_CARD_FIELDS alone, never with text from the
// description. Issue, revision and repository always come from the caller, never from the card.
import { commentHtml } from '@/lib/comment-html';

/** The fields a card must fill, in the order they are reported. */
export const WORK_CARD_FIELDS = ['context', 'needs', 'tests', 'size'] as const;
export type WorkCardField = typeof WORK_CARD_FIELDS[number];

/** What the caller already knows from the database. */
export interface WorkCardTrusted { issueKey: string; revision: string; repositoryId: string }
export interface WorkCardTest { file: string; name: string }
export interface WorkCardV1 {
  version: 1;
  issueKey: string;
  revision: string;
  repositoryId: string;
  context: string;
  /** `no-write` when "May change" says nothing in the repository. */
  mode: 'write' | 'no-write';
  /** Repository-relative paths and patterns from "May change". */
  paths: string[];
  /** Issue keys from "Needs"; empty for "nothing". */
  needs: string[];
  /** Interface versions such as `Card@1`. */
  consumes: string[];
  produces: string[];
  tests: WorkCardTest[];
  size: number;
}
export type WorkCardReading =
  | { ok: true; card: WorkCardV1 }
  | { ok: false; reason: 'no-card' | 'unreadable' | 'incomplete'; missing: WorkCardField[] };

/** The longest description an issue can store. */
export const MAX_WORK_CARD_DESCRIPTION = 100000;

const MAX_ITEMS = 200;
const MAX_TEXT = 300;

// Text as it is displayed: no tags, entities decoded, no invisible characters, single spaces.
const decode = (html: string) => html.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ')
  .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) return codePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return codePoint(parseInt(lower.slice(1), 10));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[lower] ?? entity;
  })
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
const codePoint = (value: number) => (value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '');
// Heading text as it is compared: lower case, single spaces, no punctuation at the ends.
const comparable = (html: string) => decode(html).toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

interface Item { text: string; html: string; depth: number; parent: number }

// The list items of a piece of displayed HTML: each item's own HTML and text without the items it
// holds, how deep it is and which item holds it.
function listItems(html: string): Item[] {
  const items: Item[] = [];
  const open: number[] = [];
  for (const [token, closing, name] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/gi)) {
    if (name?.toLowerCase() === 'li') {
      if (closing) open.pop();
      else {
        if (items.length >= MAX_ITEMS) return [];
        items.push({ text: '', html: '', depth: open.length + 1, parent: open.length ? open[open.length - 1] : -1 });
        open.push(items.length - 1);
      }
    } else if (open.length) items[open[open.length - 1]].html += token;
  }
  return items.map(item => ({ ...item, text: decode(item.html) }));
}

// A labelled line: "Label: value". Labels are compared in lower case with single spaces.
const LABELS: Record<string, keyof Lines> = {
  context: 'context', needs: 'needs', consumes: 'consumes', produces: 'produces',
  tests: 'tests', 'tests, written first': 'tests', size: 'size',
};
interface Lines { context: Item[]; needs: Item[]; consumes: Item[]; produces: Item[]; tests: Item[]; size: Item[] }
const labelled = (text: string) => {
  const match = /^([A-Za-z][A-Za-z ,'’-]{0,60}):\s*([\s\S]*)$/.exec(text);
  return match ? { label: match[1].toLowerCase().replace(/\s+/g, ' ').trim(), value: match[2].trim() } : null;
};

// A value still holding the template's angle-bracket placeholder, or nothing at all.
const unfilled = (value: string) => value === '' || /<[^<>]*>/.test(value);
const startsNothing = (value: string) => /^nothing\b/i.test(value);

// PREFIX-NUMBER or PREFIX-TYPE+NUMBER, as in CLB-12 and DNN1-T2.
const ISSUE_KEY = /\b[A-Z][A-Z0-9]{1,9}-[A-Z]{0,4}\d{1,7}\b/g;
// Anything written like an issue key, so a key that is not one is noticed instead of left out.
const KEY_LIKE = /\b[A-Z][A-Za-z0-9]*-[A-Za-z]*\d+\b/g;
// An interface version, Name@N, as in Card@1.
const INTERFACE = /^[A-Za-z][A-Za-z0-9]{0,63}@\d{1,6}$/;
// Anything written like an interface, so one that is not a supported Name@N is noticed instead of left out:
// a word with an @ after it (Card@, Card@1.2) or an @ before a digit (@1). Module paths (@/lib/x, @types/x) are not.
const INTERFACE_LIKE = /[\w.-]+@[\w.@-]*|@\d[\w.@-]*/g;
const CONTEXT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// A path that leaves the repository: absolute, a parent step (even with punctuation after it), a URL or a backslash.
const escapes = (token: string) => /\\|:\/\/|^\/|(?:^|\/)\.\.(?:\/|[.,;:]*$)/.test(token);

// A repository-relative path or pattern, or null for anything else.
function repositoryPath(token: string): string | null {
  const raw = token.replace(/^[`'"“”‘’]+|[`'"“”‘’]+$/g, '');
  if (escapes(raw)) return null;
  const path = raw.replace(/[.,;:]+$/, '');
  if (!path || path.length > MAX_TEXT) return null;
  if (!/^[A-Za-z0-9._\-/*{},[\]()@+!]+$/.test(path)) return null;
  if (path.startsWith('/') || path.split('/').some(part => part === '..')) return null;
  return path;
}

// "May change": the first word of each comma-separated item, in code or not; the rest of an item is
// a note, and an item starting "nothing" ("nothing else") is a note alone. A first word that is not
// a repository path spoils them all: a declared path is never left out quietly.
function changedPaths(text: string): string[] | null {
  const paths: string[] = [];
  for (const token of splitItems(text).map(item => item.split(' ')[0])) {
    if (/^nothing\b/i.test(token)) continue;
    const path = repositoryPath(token);
    if (!path) return null;
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}
// Commas split items, except inside braces or brackets, as in `src/lib/agent-{seats,tokens}.ts`.
function splitItems(text: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '{' || char === '[') depth++;
    if (char === '}' || char === ']') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) { items.push(current.trim()); current = ''; } else current += char;
  }
  items.push(current.trim());
  return items.filter(Boolean);
}

function readContext(lines: Item[]) {
  if (lines.length !== 1) return null;
  const value = labelled(lines[0].text)!.value;
  const match = /^([^.\s]+)\s*\.\s*May change:\s*([\s\S]*)$/i.exec(value);
  if (!match || unfilled(value) || !CONTEXT_NAME.test(match[1]) || match[1].length > 64) return null;
  const change = match[2].trim();
  const paths = changedPaths(change);
  if (!paths) return null;
  // "Nothing" beside a declared path contradicts itself, so neither reading is taken.
  if (/^nothing\b/i.test(change)) return paths.length ? null : { context: match[1], mode: 'no-write' as const, paths };
  return paths.length ? { context: match[1], mode: 'write' as const, paths } : null;
}

function readNeeds(lines: Item[]) {
  if (lines.length !== 1) return null;
  const value = labelled(lines[0].text)!.value;
  if (unfilled(value)) return null;
  const keys = [...new Set(value.match(ISSUE_KEY) ?? [])];
  if ((value.match(KEY_LIKE) ?? []).some(token => !keys.includes(token))) return null;
  return keys.length || startsNothing(value) ? keys : null;
}

function readInterfaces(lines: Item[]) {
  if (lines.length > 1) return null;
  const value = lines.length ? labelled(lines[0].text)!.value : '';
  const interfaces = (value.match(INTERFACE_LIKE) ?? []).map(token => token.replace(/[.-]+$/, ''));
  return interfaces.every(name => INTERFACE.test(name)) ? [...new Set(interfaces)] : null;
}

function readTests(lines: Item[], items: Item[]) {
  if (lines.length !== 1) return null;
  const index = items.indexOf(lines[0]);
  const inline = labelled(lines[0].text)!.value;
  const entries = [...(inline ? [inline] : []), ...items.filter(item => item.parent === index).map(item => item.text)];
  if (!entries.length) return null;
  const tests: WorkCardTest[] = [];
  for (const entry of entries) {
    const match = /^(.+?)\s+›\s+(.+)$/.exec(entry);
    if (!match || unfilled(entry)) return null;
    const file = repositoryPath(match[1]);
    const name = match[2].replace(/\s*\(criteri(?:on|a)\s+[^)]*\)\s*$/i, '').replace(/^["“'‘]|["”'’]$/g, '').trim();
    if (!file || !name || name.length > MAX_TEXT) return null;
    tests.push({ file, name });
  }
  return tests;
}

function readSize(lines: Item[]) {
  if (lines.length !== 1) return null;
  const match = /^(\d{1,3})(?:\s+points?)?\.?$/i.exec(labelled(lines[0].text)!.value);
  return match ? Number(match[1]) : null;
}

const trustedText = (value: unknown) => typeof value === 'string' && value !== '' && value.length <= MAX_TEXT;

/**
 * Read the `## Work card` section of an issue description. A card is a heading line, at any level,
 * whose whole text is "Work card"; the words in a sentence, a code span or a code block are not one.
 * The result is Card v1, or the reason there is none and the required fields that are missing,
 * empty, still a `<placeholder>` or invalid. It never throws on the description.
 */
export function readWorkCard(description: unknown, trusted: WorkCardTrusted): WorkCardReading {
  if (!trusted || !trustedText(trusted.issueKey) || !trustedText(trusted.revision) || !trustedText(trusted.repositoryId)) {
    throw new TypeError('readWorkCard needs the issue key, revision and repository identity from the caller');
  }
  const fail = (reason: 'no-card' | 'unreadable' | 'incomplete', missing: WorkCardField[] = []): WorkCardReading => ({ ok: false, reason, missing });
  if (typeof description !== 'string' || description.length > MAX_WORK_CARD_DESCRIPTION) return fail('unreadable');
  let parts: string[];
  try {
    // Text before the first heading, then heading, content, heading, content, ...
    parts = commentHtml(description, null, true).split(/<h[1-6]\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/h[1-6]>/i);
  } catch {
    return fail('unreadable');
  }
  const cards: string[] = [];
  for (let index = 1; index < parts.length; index += 2) {
    if (comparable(parts[index]) === 'work card') cards.push(parts[index + 1] ?? '');
  }
  if (!cards.length) return fail('no-card');
  if (cards.length > 1) return fail('unreadable');

  const html = cards[0];
  const items = listItems(html);
  const lines: Lines = { context: [], needs: [], consumes: [], produces: [], tests: [], size: [] };
  for (const item of items) {
    const line = item.depth === 1 ? labelled(item.text) : null;
    const key = line && Object.hasOwn(LABELS, line.label) ? LABELS[line.label] : undefined;
    if (key) lines[key].push(item);
  }
  const context = readContext(lines.context);
  const needs = readNeeds(lines.needs);
  const tests = readTests(lines.tests, items);
  const size = readSize(lines.size);
  const consumes = readInterfaces(lines.consumes);
  const produces = readInterfaces(lines.produces);
  const found: Record<WorkCardField, unknown> = { context, needs, tests, size };
  const missing = WORK_CARD_FIELDS.filter(field => found[field] === null);
  if (missing.length || !context || !needs || !tests || size === null) return fail('incomplete', missing);
  // Consumes and Produces may be left out, but one written that cannot be read spoils the card.
  if (!consumes || !produces) return fail('unreadable');

  return {
    ok: true,
    card: {
      version: 1,
      issueKey: trusted.issueKey,
      revision: trusted.revision,
      repositoryId: trusted.repositoryId,
      context: context.context,
      mode: context.mode,
      paths: context.paths,
      needs,
      consumes,
      produces,
      tests,
      size,
    },
  };
}

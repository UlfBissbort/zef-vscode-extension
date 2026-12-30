/**
 * Rebuilds the raw HTML of a Markdown document from parsed values and a small allow-list,
 * so that document text cannot become active HTML. Anything unknown is shown as text.
 */

/** Escape for text or a quoted attribute. HTML entities that the author wrote keep their meaning. */
export function escapeKeepingEntities(value: string): string {
    return value.replace(/&(?!(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);)/gi, '&amp;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The URL, or null if it is not allowed in this place. */
export function safeUrl(url: string, kind: 'link' | 'image' | 'frame'): string | null {
    if (kind === 'frame') { return /^https?:\/\//i.test(url) ? url : null; }
    const compact = url.replace(/[\u0000-\u0020]/g, '');
    if (/^[^/?]*&(#|[a-z][a-z\d]*;)/i.test(compact)) { return null; }    // an entity could hide a colon
    const scheme = /^([^/?#:]*):/.exec(compact)?.[1].toLowerCase();
    if (scheme === undefined || scheme === 'http' || scheme === 'https') { return url; }
    if (kind === 'link') { return scheme === 'mailto' || scheme === 'file' ? url : null; }
    const drive = /^[a-z]$/.test(scheme);
    return drive || /^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(compact) ? url : null;
}

// Anchors get a prefix, so they cannot imitate the ids of the preview page.
const anchor = (value: string) => value && !/\s/.test(value) ? `user-content-${value}` : null;

export function safeLink(href: string): string | null {
    return /^#./.test(href) ? `#user-content-${href.slice(1)}` : safeUrl(href, 'link');
}

// The value starts with a visible character, so that long runs of spaces cannot make the match slow.
const STYLE = /^(width|height|max-width|aspect-ratio|text-align|color|background-color)\s*:\s*([\w.%#/-][\w.%#\s/-]*)$/i;
const style = (value: string) => value.split(';').map(part => STYLE.exec(part.trim()))
    .flatMap(match => match ? [`${match[1].toLowerCase()}: ${match[2]}`] : []).join('; ') || null;

const size = (value: string) => /^\d+(\.\d+)?(%|px)?$/.test(value) ? value : null;
const word = (value: string) => /^[\w-]+$/.test(value) ? value : null;
const text = (value: string) => value;

/** For each attribute, a function that returns the value to write, or null to drop it. */
type Attributes = Record<string, (value: string) => string | null>;

const COMMON: Attributes = { style, align: word, valign: word, width: size, height: size, title: text, id: anchor };
const CELL: Attributes = { ...COMMON, colspan: size, rowspan: size };
const PLAIN = 'br hr p div span center b i u s em strong small big mark del ins sub sup kbd var samp tt code pre blockquote q cite abbr '
    + 'summary ul li dl dt dd h1 h2 h3 h4 h5 h6 thead tbody tfoot tr caption colgroup font figure figcaption picture section article';
const TAGS = new Map<string, Attributes>([
    ...PLAIN.split(' ').map((tag): [string, Attributes] => [tag, COMMON]),
    ['a', { ...COMMON, href: safeLink, name: anchor }],
    ['img', { ...COMMON, src: value => safeUrl(value, 'image'), alt: text }],
    ['iframe', { style, width: size, height: size, title: text, src: value => safeUrl(value, 'frame') }],
    ['details', { ...COMMON, open: () => '' }],
    ['ol', { ...COMMON, start: size }],
    ['table', { ...COMMON, border: size, cellpadding: size, cellspacing: size }],
    ['td', CELL], ['th', CELL],
    ['col', { ...COMMON, span: size }],
]);

// Video players need their own origin. The frame cannot navigate the preview away.
const FRAME = ' sandbox="allow-scripts allow-same-origin allow-popups allow-presentation" allow="fullscreen; encrypted-media; picture-in-picture"';

const ATTRIBUTE = /([a-z_:@][\w:.@-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
/** A comment, a whole style or script element, or one complete tag. */
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>|<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z_:@][\w:.@-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gi;

function safeTag(raw: string, closing: boolean, tag: string, attributes: string): string {
    if (tag === 'source') { return ''; }    // the <img> of the same <picture> is shown
    const allowed = TAGS.get(tag);
    if (!allowed) { return escapeKeepingEntities(raw); }
    if (closing) { return tag === 'iframe' ? '' : `</${tag}>`; }

    const values = new Map<string, string>();
    for (const [, name, double, single, bare] of attributes.matchAll(ATTRIBUTE)) {
        const key = name.toLowerCase();
        const value = Object.prototype.hasOwnProperty.call(allowed, key) ? allowed[key]((double ?? single ?? bare ?? '').trim()) : null;
        const target = key === 'name' ? 'id' : key;
        if (value !== null && !values.has(target)) { values.set(target, value); }
    }
    if ((tag === 'img' || tag === 'iframe') && !values.has('src')) { return escapeKeepingEntities(raw); }
    const written = [...values].map(([name, value]) => ` ${name}="${escapeKeepingEntities(value)}"`).join('');
    return tag === 'iframe' ? `<iframe${written}${FRAME}></iframe>` : `<${tag}${written}>`;
}

export function safeRawHtml(raw: string): string {
    if (raw.trim() === '<div class="blank-line"></div>') { return raw; }   // written by the preview itself
    let html = '';
    let end = 0;
    for (const match of raw.matchAll(TOKEN)) {
        const [token, , slash, tag, attributes] = match;
        html += escapeKeepingEntities(raw.slice(end, match.index));
        if (tag) { html += safeTag(token, slash === '/', tag.toLowerCase(), attributes); }   // the rest is dropped
        end = match.index! + token.length;
    }
    return html + escapeKeepingEntities(raw.slice(end));
}

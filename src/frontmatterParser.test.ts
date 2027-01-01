/* +++
ET.TypeScriptFile('🍃-54bf2d4e068a2878701b',
  tag_=[],
  created=Time('2026-01-23 08:32:10 +0800')
)
+++ */

/**
 * Simple tests for frontmatter parser
 * Run with: npx ts-node src/frontmatterParser.test.ts
 */

import { 
    parseZefFrontmatter, 
    getDocumentSettings, 
    shouldPersistSvelteOutput,
    stripFrontmatter,
    parseDocumentFrontmatter,
    renderDocumentFrontmatter
} from './frontmatterParser';

// Test helper
function test(name: string, fn: () => void) {
    try {
        fn();
        console.log(`✅ ${name}`);
    } catch (e) {
        console.log(`❌ ${name}`);
        console.error(e);
    }
}

function assertEqual<T>(actual: T, expected: T, msg?: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${msg || 'Assertion failed'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

// Tests
console.log('\n=== Frontmatter Parser Tests ===\n');

test('parseZefFrontmatter: returns null for no frontmatter', () => {
    const text = '# Hello World\n\nSome content';
    assertEqual(parseZefFrontmatter(text), null);
});

test('parseZefFrontmatter: parses empty frontmatter', () => {
    const text = '---zef\n---\n\n# Hello';
    assertEqual(parseZefFrontmatter(text), {});
});

test('parseZefFrontmatter: parses svelte.persist_output = false', () => {
    const text = `---zef
[svelte]
persist_output = false
---

# Hello`;
    const result = parseZefFrontmatter(text);
    assertEqual(result?.svelte?.persist_output, false);
});

test('parseZefFrontmatter: parses svelte.persist_output = true', () => {
    const text = `---zef
[svelte]
persist_output = true
---

# Hello`;
    const result = parseZefFrontmatter(text);
    assertEqual(result?.svelte?.persist_output, true);
});

test('parseZefFrontmatter: returns null for invalid TOML', () => {
    const text = `---zef
this is not valid toml [[[
---

# Hello`;
    assertEqual(parseZefFrontmatter(text), null);
});

test('parseZefFrontmatter: ignores if not at start', () => {
    const text = `# Hello

---zef
[svelte]
persist_output = false
---`;
    assertEqual(parseZefFrontmatter(text), null);
});

test('getDocumentSettings: returns defaults when no frontmatter', () => {
    const text = '# Hello';
    const settings = getDocumentSettings(text);
    assertEqual(settings.svelte?.persist_output, false);
});

test('getDocumentSettings: merges with defaults', () => {
    const text = `---zef
[svelte]
persist_output = false
---`;
    const settings = getDocumentSettings(text);
    assertEqual(settings.svelte?.persist_output, false);
});

test('shouldPersistSvelteOutput: returns false by default', () => {
    const text = '# Hello';
    assertEqual(shouldPersistSvelteOutput(text), false);
});

test('shouldPersistSvelteOutput: returns false when set', () => {
    const text = `---zef
[svelte]
persist_output = false
---`;
    assertEqual(shouldPersistSvelteOutput(text), false);
});

test('stripFrontmatter: removes frontmatter block', () => {
    const text = `---zef
[svelte]
persist_output = false
---

# Hello`;
    const result = stripFrontmatter(text);
    assertEqual(result, '\n# Hello');
});

test('stripFrontmatter: returns text unchanged when no frontmatter', () => {
    const text = '# Hello\n\nWorld';
    assertEqual(stripFrontmatter(text), text);
});

test('parseDocumentFrontmatter: parses YAML fields', () => {
    const result = parseDocumentFrontmatter(`---
author: Ulf Bissbort
tags:
  - yaml
  - obsidian
---
# Hello`);
    assertEqual(result?.format, 'yaml');
    assertEqual(result?.fields.tags, ['yaml', 'obsidian']);
});

test('parseDocumentFrontmatter: ignores horizontal rules outside a header', () => {
    const text = `# A document without frontmatter

Some prose.

---

## A section

More prose.

---

## Another section`;
    assertEqual(parseDocumentFrontmatter(text), null);
    assertEqual(stripFrontmatter(text), text);
});

test('parseDocumentFrontmatter: parses TOML identity and multiary field', () => {
    const result = parseDocumentFrontmatter(`+++
this = "ET.MarkdownDocument('🍃-example')"
importance = 1
tag_ = ["bug", "markdown"]
+++
# Hello`);
    assertEqual(result?.format, 'toml');
    assertEqual(result?.fields.tag_, ['bug', 'markdown']);
});

test('parseDocumentFrontmatter: parses Zen Zef Header entity metadata', () => {
    const text = `+++
ET.MarkdownDocument('🍃-7d2a91c4e8f053b76a1d',
  title='Zef Service Subscription Lifecycle - Final Implementation Design',
  importance=1,
  tag_=['zef', 'zefnet', 'service-subscription', 'lease', 'protocol', 'implementation-design'],
  created=Time('2026-08-25 12:00:00 +0800')
)
+++
# Hello`;
    const result = parseDocumentFrontmatter(text);
    assertEqual(result?.format, 'zen');
    assertEqual(result?.fields.this, "ET.MarkdownDocument('🍃-7d2a91c4e8f053b76a1d')");
    assertEqual(result?.fields.title, 'Zef Service Subscription Lifecycle - Final Implementation Design');
    assertEqual(result?.fields.importance, 1);
    assertEqual(result?.fields.tag_, ['zef', 'zefnet', 'service-subscription', 'lease', 'protocol', 'implementation-design']);
    assertEqual(result?.fields.created, 'Time("2026-08-25 12:00:00 +0800")');
    assertEqual(stripFrontmatter(text), '# Hello');
    const html = renderDocumentFrontmatter(result);
    if (html.includes('frontmatter-error') || !html.includes('document-identity') || !html.includes('implementation-design') || !html.includes('25 Aug 2026 · 12:00:00')) {
        throw new Error('Zen metadata was not rendered as document properties');
    }
});

test('parseDocumentFrontmatter: parses Zen sets, lists and nested entities in multiary fields', () => {
    const a = "ET.MarkdownDocument('🍃-5d2b42fce35930c76138')";
    const b = "ET.MarkdownDocument('🍃-a1ea9e7f25d7ff17f145')";
    const result = parseDocumentFrontmatter(`+++
ET.MarkdownDocument('🍃-2f21215eaade66d0d0f0',
  based_on_={${a}, ${b}, ${a}},
  single_={${a}},
  tag_=['x', 'y', 'x',],
  trailing_={'x', 'y',},
  empty_={},
  options={'k': 1, 'l': {'m', 'n'},},
  read_next=${a},
  nested_={ET.Note(label='hi', part_=[1, 2])},
)
+++
`);
    assertEqual(result?.error, undefined);
    assertEqual(result?.fields.based_on_, [a, b]);
    assertEqual(result?.fields.single_, [a]);
    assertEqual(result?.fields.tag_, ['x', 'y', 'x']);
    assertEqual(result?.fields.trailing_, ['x', 'y']);
    assertEqual(result?.fields.options, { k: 1, l: ['m', 'n'] });
    assertEqual(result?.fields.read_next, a);
    assertEqual(result?.fields.nested_, ["ET.Note(label='hi', part_=[1, 2])"]);
    const html = renderDocumentFrontmatter(result);
    if (!html.includes('<span class="frontmatter-chip">ET.MarkdownDocument(&#39;🍃-a1ea9e7f25d7ff17f145&#39;)</span>')) {
        throw new Error('set members were not rendered as chips');
    }
});

test('parseDocumentFrontmatter: joins neighbouring Zen strings, reads triple quotes and grouping parentheses', () => {
    const header = (fields: string) => parseDocumentFrontmatter(`+++\nET.A('🍃-2f21215eaade66d0d0f0',\n${fields}\n)\n+++\n`);
    const result = header(`  summary=(
    'first '
    "second, "   # a comment
    'third'
  ),
  long='''It's "long"\nover two lines.''',
  double="""a ''' b""",
  empty='',
  tuple=('a', 'b'),
  one=('a',),
  tag_=['x' 'y', 'z']`);
    assertEqual(result?.error, undefined);
    assertEqual(result?.fields.summary, 'first second, third');
    assertEqual(result?.fields.long, 'It\'s "long"\nover two lines.');
    assertEqual(result?.fields.double, "a ''' b");
    assertEqual(result?.fields.empty, '');
    assertEqual(result?.fields.tuple, ['a', 'b']);
    assertEqual(result?.fields.one, ['a']);
    assertEqual(result?.fields.tag_, ['xy', 'z']);
    for (const broken of ["title='the reader's guide'", "title='''open", "title='a' b", "title=('a' 'b'"]) {
        if (!header(broken)?.error) throw new Error(`accepted ${broken}`);
    }
});

test('parseDocumentFrontmatter: rejects mixed Zen sets and dictionaries', () => {
    for (const value of ["{'a': 1, 'b'}", "{'a', 'b': 1}", "{'a'"]) {
        const result = parseDocumentFrontmatter(`+++\nET.A('🍃-2f21215eaade66d0d0f0', x=${value})\n+++\n`);
        if (!result?.error) throw new Error(`accepted ${value}`);
    }
});

test('parseDocumentFrontmatter: reports malformed claimed Zen headers as Zen errors', () => {
    const result = parseDocumentFrontmatter(`+++
ET.MarkdownDocument('not-a-leaf-uid', title='Broken')
+++
`);
    assertEqual(result?.format, 'zen');
    if (!result?.error?.includes('requires a leaf')) {
        throw new Error(`unexpected Zen error: ${result?.error}`);
    }
});

test('stripFrontmatter: removes YAML, TOML, and Zen blocks', () => {
    assertEqual(stripFrontmatter('---\na: 1\n---\n# YAML'), '# YAML');
    assertEqual(stripFrontmatter('+++\na = 1\n+++\n# TOML'), '# TOML');
    assertEqual(stripFrontmatter("+++\nET.MarkdownDocument('🍃-7d2a91c4e8f053b76a1d')\n+++\n# Zen"), '# Zen');
});

test('renderDocumentFrontmatter: renders quality and importance values from 0 to 5 as ratings', () => {
    const frontmatter = parseDocumentFrontmatter(`+++
quality = 3
importance = 5
+++
`);
    const html = renderDocumentFrontmatter(frontmatter);
    if (!html.includes('aria-label="3 out of 5 stars"') || !html.includes('aria-label="5 out of 5 stars"')) {
        throw new Error('valid rating fields were not rendered as stars');
    }
});

test('renderDocumentFrontmatter: leaves invalid rating values as text', () => {
    const frontmatter = parseDocumentFrontmatter(`+++
quality = 6
importance = 2.5
+++
`);
    const html = renderDocumentFrontmatter(frontmatter);
    if (html.includes('frontmatter-rating') || !html.includes('>6</span>') || !html.includes('>2.5</span>')) {
        throw new Error('invalid rating fields were not rendered as plain values');
    }
});

test('renderDocumentFrontmatter: renders full identity before untitled properties', () => {
    const frontmatter = parseDocumentFrontmatter(`+++
this = "ET.MarkdownDocument('🍃-example')"
tag_ = ["bug"]
created = "Time('2026-07-21 01:18:16 +0800')"
+++
`);
    const html = renderDocumentFrontmatter(frontmatter);
    const identityIndex = html.indexOf('document-identity');
    const propertiesIndex = html.indexOf('frontmatter-properties');
    if (identityIndex < 0 || propertiesIndex < 0 || identityIndex >= propertiesIndex) {
        throw new Error('identity was not rendered before properties');
    }
    if (!html.includes('ET.MarkdownDocument(&#39;🍃-example&#39;)')) {
        throw new Error('full identity was not rendered');
    }
    if (!html.includes('document-identity-copy') || !html.includes('data-identity="ET.MarkdownDocument(&#39;🍃-example&#39;)"')) {
        throw new Error('identity copy control was not rendered');
    }
    if (html.includes('<h2>Properties</h2>')) {
        throw new Error('properties title should not be rendered');
    }
    if (!html.includes('>tag</span>') || html.includes('>tag_</span>')) {
        throw new Error('multiary field label was not normalized');
    }
    if (!html.includes('frontmatter-time') || !html.includes('frontmatter-time-label') || !html.includes('21 Jul 2026 · 01:18:16') || !html.includes('UTC+08:00')) {
        throw new Error('typed Time value was not rendered');
    }
});

console.log('\n=== Tests Complete ===\n');

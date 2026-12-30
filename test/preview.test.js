// Renders documents through the real preview code (with a stub of the vscode module) and checks them in Chrome.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { startChrome } = require('./chrome');

const nothing = new Proxy(function () {}, {
    get: (_target, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : nothing,
    apply: () => nothing,
    construct: () => nothing,
});
const vscode = {
    window: { activeTextEditor: undefined, createWebviewPanel: undefined },
    workspace: { getConfiguration: () => ({ get: (_key, otherwise) => otherwise }) },
    Uri: { file: fsPath => ({ fsPath, toString: () => `file://${fsPath}` }), joinPath: ({ fsPath }, ...parts) => vscode.Uri.file(path.join(fsPath, ...parts)) },
};
for (const part of [vscode, vscode.window, vscode.workspace]) { Object.setPrototypeOf(part, nothing); }
const load = Module._load;
let replaced = {};
Module._load = (request, ...rest) => request === 'vscode' ? vscode : replaced[request] ?? load(request, ...rest);
const { renderMarkdown } = require('../out/previewPanel');

const EXTENSION = path.join(__dirname, '..');
let page = '';
const server = http.createServer((request, response) => {
    if (request.url === '/') { return response.setHeader('Content-Type', 'text/html').end(page); }
    const file = decodeURI(new URL(request.url, 'http://x').pathname);
    if (file.endsWith('.png')) { response.setHeader('Content-Type', 'image/png'); }
    fs.readFile(file, (error, data) => response.writeHead(error ? 404 : 200).end(data));
});

let chrome;
before(async () => {
    chrome = await startChrome();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
});
after(async () => {
    await chrome.close();
    server.close();
});

/** Elements of the parsed HTML, as [tag, attributes, text], without the icon that the renderer adds to a callout. */
const parsed = html => chrome.evaluate(`Array.from(
    new DOMParser().parseFromString(${JSON.stringify(html)}, 'text/html').querySelectorAll('body *:not(.callout-icon *)'),
    e => [e.localName, Object.fromEntries(Array.from(e.attributes, a => [a.name, a.value])), e.textContent])`);

const ATTACKS = [
    '<img src=x onerror=alert(1)>',
    'text <code><img src=x onerror=alert(1) //',
    '<kbd><svg/onload=alert(1)//',
    '<script>alert(1)</script>',
    '<div>\n<script src="https://a.b/x.js">',
    '<style>button { position: fixed }</style>',
    '<b/onmouseover=alert(1)>x</b>',
    '<a title=\'"onclick="alert(1)\'>x</a>',
    '<details open ontoggle=alert(1)>',
    '<math><mtext></mtext><mglyph><style><img src=x onerror=alert(1)></style>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<iframe src="https://a.b/" srcdoc="x" onload=alert(1) sandbox="allow-top-navigation"></iframe>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="java&#115;cript&colon;alert(1)">x</a>',
    '<a href="java\tscript:alert(1)">x</a>',
    '<a href="vbscript:x">x</a><img src="data:text/html,x">',
    '[x](javascript:alert(1))',
    '[x](java&Tab;script:alert(1))',
    '![x](javascript:alert(1))',
    '![x](https://a.b/"onerror="alert(1))',
    '$<img src=x onerror=alert(1)>$',
    '<a title="$"onclick=alert(1) x="$">x</a>',
    '<a title="[[ onclick=alert(1) x ]] [[ " ]]">x</a>',
    '[[<img src=x onerror=alert(1)>]] [[a" onclick="alert(1)|b]]',
    '> [!note] <img src=x onerror=alert(1)>\n> <svg onload=alert(1)>',
    '<div class="zef-entity-render" data-zef-entity-html="PHNjcmlwdD4=" id="output-area-1" style="position:fixed;background:url(https://a.b)"></div>',
    '<p id="run-btn-1" __proto__="x" constructor="y">x</p>',
    '```x"onclick="alert(1)\n<img src=x onerror=alert(1)>\n```',
    '<iframe src="//a.b/x"></iframe><iframe src="relative.html"></iframe><iframe src="file:///etc/hosts"></iframe>',
];

test('hostile Markdown gives no active content', async () => {
    const ALLOWED = /^(style|align|valign|width|height|title|id|href|src|alt|open|sandbox|allow|class|data-(target|lang)|type|checked)$/;
    for (const attack of ATTACKS) {
        for (const [tag, attributes] of await parsed(renderMarkdown(attack))) {
            const seen = `${attack}\n→ <${tag} ${JSON.stringify(attributes)}>`;
            assert.doesNotMatch(tag, /^(script|style|svg|math|object|embed|form|base|meta|link)$/, seen);
            for (const [name, value] of Object.entries(attributes)) {
                assert.match(name, ALLOWED, seen);
                if (name === 'id') { assert.match(value, /^user-content-/, seen); }
                if (name === 'style') { assert.doesNotMatch(value, /position|url/, seen); }
                if (name === 'href' || name === 'src') { assert.doesNotMatch(value.replace(/[\0- ]/g, ''), /^(javascript|vbscript|data:text)/i, seen); }
            }
            if (tag === 'iframe') {
                assert.equal(attributes.sandbox, 'allow-scripts allow-same-origin allow-popups allow-presentation', seen);
                assert.match(attributes.src, /^https?:\/\//i, seen);
            }
        }
    }
});

test('a long style attribute does not block the extension host', () => {
    const started = performance.now();
    renderMarkdown(`<p style="width:${' '.repeat(4000)}x!">`);
    assert.ok(performance.now() - started < 1000);
});

test('an ampersand in a file name is kept', async () => {
    const images = (await parsed(renderMarkdown('![x](R&D.png) <img src="R&D/a.png">'))).filter(([tag]) => tag === 'img');
    assert.deepEqual(images.map(([, attributes]) => attributes.src), ['R&D.png', 'R&D/a.png']);
});

test('ordinary Markdown and HTML survive', async () => {
    const elements = await parsed(renderMarkdown([
        '<iframe width="200" height="113" src="https://www.youtube.com/embed/x?start=1&rel=0" title="Video" allow="autoplay" allowfullscreen style="width: 100%; aspect-ratio: 16 / 9; height: auto;"></iframe>',
        '<a name="here"></a> [jump](#here) <a href="https://a.b/?x=1&amp;y=2" class="z">link</a>',
        '<div align="center"><img src="a b\'s.png" alt="A &amp; B" width="50%"></div>',
        '> [!tip] Title\n> body',
        '- [x] done',
        '[[Don\'t & do|the `link`]]',
        'Vec<string> costs $a<b$ and `<i>`',
        '<table border="1"><tr><td colspan="2">cell</td></tr></table>',
        '<details open><summary>more</summary>text</details>',
    ].join('\n\n')));
    const find = (tag, test = () => true) => elements.find(([name, attributes, text]) => name === tag && test(attributes, text));

    const [, frame] = find('iframe');
    assert.equal(frame.src, 'https://www.youtube.com/embed/x?start=1&rel=0');
    assert.equal(frame.style, 'width: 100%; aspect-ratio: 16 / 9; height: auto');
    assert.equal(frame.height, '113');
    assert.ok(find('a', a => a.id === 'user-content-here') && find('a', a => a.href === '#user-content-here'));
    assert.ok(find('a', a => a.href === 'https://a.b/?x=1&y=2'));
    assert.ok(find('img', a => a.src === "a b's.png" && a.alt === 'A & B' && a.width === '50%'));
    assert.ok(find('div', a => a.class === 'callout callout-tip'));
    assert.ok(find('input', a => 'checked' in a && !('disabled' in a)));
    assert.ok(find('a', a => a.class === 'wiki-link' && a['data-target'] === "Don't & do") && find('code', (_a, text) => text === 'link'));
    assert.ok(find('p', (_a, text) => text === 'Vec<string> costs $a<b$ and <i>'));
    assert.ok(find('div', a => a.class === 'table-wrapper') && find('td', a => a.colspan === '2'));
    assert.ok(find('details', a => 'open' in a));
});

/** Shows a document in the real page. The page and the extension exchange their messages as in VS Code. */
async function openPreview(text, replacements = {}) {
    replaced = replacements;
    for (const file of Object.keys(require.cache)) { if (file.startsWith(path.join(EXTENSION, 'out'))) { delete require.cache[file]; } }
    const preview = require('../out/previewPanel');
    // The Store answers with what a hostile document may have put there.
    const store = require('../out/tokoloshService').TokoloshService.getInstance();
    store.resolveTextValue = async () => HOSTILE_HTML;
    store.request = async ({ command }) => ({ __type: command.hash.data_type, data: 'x"onerror="PWN(\'stored image\')' });

    const origin = `http://127.0.0.1:${server.address().port}`;
    let receive;
    const toPage = [];
    const webview = {
        asWebviewUri: uri => origin + encodeURI(uri.fsPath),
        onDidReceiveMessage: handler => { receive = handler; },
        postMessage: async message => { toPage.push(message); },
    };
    const uri = vscode.Uri.file(path.join(__dirname, 'fixtures', 'document.zef.md'));
    const document = { uri, fileName: uri.fsPath, languageId: 'markdown', getText: () => text };
    vscode.window.activeTextEditor = { document };
    vscode.window.createWebviewPanel = () => ({ webview, onDidDispose() {} });
    preview.createPreviewPanel({ extensionPath: EXTENSION });
    await preview.updatePreview(document);

    page = webview.html.replace('<head>', `<head><script>
        window.ran = []; window.sent = [];
        window.PWN = what => { ran.push(what); };
        window.acquireVsCodeApi = () => ({ postMessage: message => { sent.push(message); }, getState() {}, setState() {} });
    </script>`);
    await chrome.open(origin);
    return {
        preview, uri,
        sent: () => chrome.evaluate('sent'),
        /** Lets the extension answer everything the page has sent since the last call. */
        async exchange() {
            for (const message of await chrome.evaluate('sent.splice(0)')) { await receive(message); }
            for (const message of toPage.splice(0)) { await chrome.evaluate(`window.postMessage(${JSON.stringify(message)}, '*')`); }
        },
    };
}

async function until(expression) {
    for (let i = 0; i < 100; i++) {
        if (await chrome.evaluate(expression)) { return; }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`never true in the page: ${expression}`);
}

const HASH = `🗿-${'a'.repeat(64)}`;
const FORGE = `<script>try { parent.PWN('frame') } catch {} parent.postMessage({ type: 'cellResult', blockId: 1, result: { status: 'success', result: 'FORGED' } }, '*')</script>`;
const HOSTILE_HTML = [
    `<img src=x onerror="PWN('img')"><script>PWN('script')</script><style>body { display: none }</style>`,
    `<svg onload="PWN('svg')"><image href=x onerror="PWN('svg image')"/><animate onbegin="PWN('animate')" attributeName=x dur=1s /></svg>`,
    `<iframe srcdoc="<script>parent.PWN('srcdoc')</script>"></iframe><iframe src="javascript:parent.PWN('frame address')"></iframe>`,
    `<iframe sandbox="allow-scripts allow-same-origin" srcdoc="<script>parent.PWN('sandboxed srcdoc')</script>"></iframe>`,
    `<a href=" java\tscript:PWN('link')">link</a><details open ontoggle="PWN('toggle')">x</details><b onmouseover="PWN('hover')">x</b>`,
    `<math><mtext><table><mglyph><style><img src=x onerror="PWN('mutation')"></style></mglyph></table></mtext></math>`,
    `<form action="javascript:PWN('form')"><button formaction="javascript:PWN('form button')">x</button></form>`,
    `<svg><a href="#"><set attributeName=href to="javascript:PWN('set')"/><text>x</text></a></svg>`,
    `<object data="javascript:PWN('object')"></object><embed src="javascript:PWN('embed')"></div></div></body>`,
].join('\n');
const HOSTILE_DOCUMENT = [
    `+++\nthis = "ET.Note('${HOSTILE_HTML.replace(/["\\\n]/g, '')}')"\ntitle = "<img src=x onerror=PWN('title')>"\n+++`,
    HOSTILE_HTML,
    `inline <code><img src=x onerror="PWN('inline')"> <img alt="foo src=" src="x onerror=PWN('image path')">`,
    `![[missing" onerror="PWN('obsidian').png]] ![x](https://a.invalid/x'"onerror="PWN('markdown image').png)`,
    `![[PngImage('${HASH}')]] ![[ET.SvelteComponent('${HASH}')]]`,
    `$\\href{javascript:PWN('katex')}{x} <img src=x onerror="PWN('math')">$`,
    `\`\`\`python x"onclick="PWN('fence')\n${HOSTILE_HTML}\n\`\`\``,
    `\`\`\`python\n1\n\`\`\`\n\`\`\`\`Result\n${HOSTILE_HTML}\n\`\`\`\`\n\`\`\`\`Side Effects\nET.MatplotlibFigurePrinted(PngImage('${HASH}')) ${HOSTILE_HTML}\n\`\`\`\``,
    `\`\`\`svelte\n<b>x</b>\n\`\`\`\n\`\`\`\`rendered-html\n${FORGE}\n\`\`\`\``,
    `\`\`\`html\n${FORGE}\n\`\`\``,
    `\`\`\`mermaid\n%%{init: {"securityLevel": "loose"}}%%\ngraph TD; A["<img src=x onerror=PWN('mermaid')>"]-->B\nclick A href "javascript:PWN('mermaid link')"\nclick B call PWN("mermaid call")\n\`\`\``,
    `\`\`\`excalidraw\n${JSON.stringify({
        type: 'excalidraw', appState: { viewBackgroundColor: `"/><image href=x onerror="PWN('background')"/>` }, elements: [
            { type: 'rectangle', x: `0"/><image href=x onerror="PWN('drawing')"/>`, y: 0, width: 9, height: 9, strokeColor: `"/><image href=x onerror="PWN('stroke')"/>` },
            { type: 'text', x: 0, y: 0, width: 9, height: 9, text: `<image href=x onerror="PWN('drawing text')"/>` }],
    })}\n\`\`\``,
    `\`\`\`zef\nET.A(x='${HOSTILE_HTML.replace(/[\n'\\]/g, '')}')\n\`\`\``,
    `</script><script>PWN('end of script')</script><!--<script>`,
].join('\n\n');

const WITHOUT_RENDERER = { './safeMarkdown': { escapeKeepingEntities: x => x, safeRawHtml: x => x, safeUrl: x => x, safeLink: x => x } };
for (const [name, replacements] of [['', {}], [', with the check in the page alone', WITHOUT_RENDERER]]) {
    test(`a hostile document runs nothing when it is opened${name}`, async () => {
        const { preview, uri, sent, exchange } = await openPreview(HOSTILE_DOCUMENT, replacements);
        await until(`document.querySelector('.mermaid svg, .mermaid[data-processed]')`);
        // A failed kernel and its figures reach the page as a message.
        preview.sendCellResult(2, {
            cell_id: '2', status: 'error', stdout: HOSTILE_HTML, stderr: HOSTILE_HTML, result: null, side_effects: [],
            error: { type: HOSTILE_HTML, message: HOSTILE_HTML, traceback: HOSTILE_HTML },
            figures: [{ mime: `image/png"onerror="PWN('mime')`, data: 'AAAA' }, { mime: 'image/png', data: `x"onerror="PWN('figure')` }],
        }, uri);
        await exchange();
        await until(`document.getElementById('result-value-2').textContent.includes('PWN')`);
        await chrome.evaluate(`document.querySelectorAll('*').forEach(element => {
            element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            for (const attribute of element.attributes) {
                if (/^\\s*java\\s*script:/i.test(attribute.value)) { PWN(element.localName + ' ' + attribute.name); }
            }
        })`);
        await new Promise(resolve => setTimeout(resolve, 500));
        assert.deepEqual(await chrome.evaluate('ran'), []);
        assert.deepEqual(await sent(), []);
        assert.equal(await chrome.evaluate(`Array.from(document.querySelectorAll('[id^=result-value]')).some(e => e.textContent === 'FORGED')`), false);
        assert.ok(await chrome.evaluate(`document.getElementById('run-btn-1').offsetParent !== null`), 'the page is still usable');
    });
}

test('every kind of block works in the page', async () => {
    const { preview, uri, exchange } = await openPreview([
        `+++\nthis = "ET.Note('🍃-94b7ea90a474d999c060')"\n+++`,
        '# Title', 'Math $a<b$ and [[Page|link]]', '- [ ] todo', `![a](${EXTENSION}/icon.png)`, `![[ET.SvelteComponent('${HASH}')]]`,
        '```python\nprint(1 < 2)\n```',
        '```mermaid\ngraph TD; A["one<br>two"]-->B\n```',
        '```html\n<b>bold</b>\n```',
        '```excalidraw\n{"type":"excalidraw","elements":[{"type":"arrow","x":0,"y":0,"width":9,"height":9,"points":[[0,0],[9,9]]}]}\n```',
        "```zef\nGraph([ET.A('🍃-94b7ea90a474d999c060', name='x')])\n```",
        "```zef\nET.ZefSlides(content_=[ET.Slide(content_=[])])\n```",   // empty: only the frame is checked
    ].join('\n\n'));
    await chrome.evaluate(`window.copied = []; Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async text => { copied.push(text); }, write: async ([item]) => { copied.push(item.types[0]); } } })`);
    await until(`document.querySelector('.mermaid svg')`);
    await until(`document.querySelector('.katex')`);
    assert.ok(await chrome.evaluate(`document.querySelector('.excalidraw-rendered svg path[marker-end]') !== null`));
    assert.ok(await chrome.evaluate(`Array.from(document.querySelectorAll('iframe[sandbox="allow-scripts"]')).some(frame => frame.srcdoc.includes('<b>bold</b>'))`));

    await exchange();   // the deck
    await until(`document.querySelector('.zef-slides-frame')?.sandbox.value === 'allow-scripts'`);
    // The entity component runs in its frame and reports its height.
    await until(`document.querySelector('.zef-entity-render iframe')?.style.height`);

    await chrome.evaluate(`document.querySelectorAll('[data-action]').forEach(button => button.click())`);
    await until('copied.length === 3');
    assert.deepEqual((await chrome.evaluate('copied')).sort(), ["ET.Note('🍃-94b7ea90a474d999c060')", HOSTILE_HTML, 'image/png'].sort());

    await chrome.evaluate(`document.querySelector('input[type=checkbox]:not([id])').click(); document.querySelector('.wiki-link').click(); document.getElementById('run-btn-1').click()`);
    const sent = await chrome.evaluate('sent.splice(0)');
    assert.deepEqual(sent.map(message => message.type), ['toggleCheckbox', 'openWikiLink', 'runCode']);
    assert.equal(sent[2].code.trim(), 'print(1 < 2)');
    preview.sendCellResult(1, { cell_id: '1', status: 'success', stdout: '', stderr: '', result: 'True', side_effects: [] }, uri);
    await exchange();
    await until(`document.getElementById('result-value-1').textContent.trim() === 'True'`);
});

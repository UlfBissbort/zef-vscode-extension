// Runs JavaScript in pages of a headless Chrome, through its DevTools protocol.
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const CHROME = process.env.CHROME ?? {
    darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] ?? 'google-chrome';

async function startChrome() {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'zef-chrome-'));
    const chrome = spawn(CHROME, ['--headless=new', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
        { stdio: ['ignore', 'ignore', 'pipe'] });
    const address = await new Promise((resolve, reject) => {
        let log = '';
        chrome.stderr.on('data', data => {
            log += data;
            const found = /DevTools listening on (\S+)\//.exec(log);
            if (found) { resolve(new URL(found[1]).host); }
        });
        chrome.on('error', reject);
        chrome.on('exit', () => reject(new Error(`Chrome did not start (set CHROME to its path)\n${log}`)));
    });
    const targets = await (await fetch(`http://${address}/json`)).json();
    const socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));

    const waiting = new Map();
    let lastId = 0;
    let loaded = () => {};
    socket.on('message', data => {
        const message = JSON.parse(data);
        if (message.method === 'Page.loadEventFired') { loaded(); }
        waiting.get(message.id)?.(message);
    });
    async function send(method, params = {}) {
        const id = ++lastId;
        socket.send(JSON.stringify({ id, method, params }));
        const { result, error } = await new Promise(resolve => waiting.set(id, resolve));
        if (error) { throw new Error(error.message); }
        return result;
    }
    await send('Page.enable');

    return {
        async open(url) {
            const load = new Promise(resolve => { loaded = resolve; });
            await send('Page.navigate', { url });
            await load;
        },
        /** The value of an expression, which may be a promise. */
        async evaluate(expression) {
            const { result, exceptionDetails } = await send('Runtime.evaluate',
                { expression, returnByValue: true, awaitPromise: true, userGesture: true });
            if (exceptionDetails) { throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text); }
            return result.value;
        },
        async close() {
            const exited = new Promise(resolve => chrome.removeAllListeners('exit').on('exit', resolve));
            await send('Browser.close');
            socket.close();
            await exited;
            rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
        },
    };
}

module.exports = { startChrome };

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { KernelManager } from '../src/kernelManager';
import { Outcome } from '../src/kernelSession';

const PYTHON = process.env.ZEF_TEST_PYTHON ?? 'python3';
const SCRIPT = path.join(__dirname, '..', 'kernel', 'zef_kernel.py');

let kernel: KernelManager;
beforeEach(() => { kernel = new KernelManager(SCRIPT, () => {}, () => {}); });
afterEach(() => kernel.stop('test ended'));

const start = (code: string, variables = {}, python = PYTHON): Promise<Outcome> =>
    kernel.execute(python, { code, display: { theme: 'light' }, variables });

/** The value of a cell, or its error as text. */
async function run(code: string, variables = {}, python = PYTHON): Promise<string | null> {
    return shown(await start(code, variables, python));
}
function shown(outcome: Outcome): string | null {
    if (!outcome.ok) { return `failed: ${outcome.message}`; }
    const { error, result } = outcome.result;
    return error ? `${error.type}: ${error.message}` : result;
}

test('concurrent cells get their own results, in order', async () => {
    assert.deepEqual(
        await Promise.all([run('import time; time.sleep(0.2); x = 1; "A"'), run('x += 1; "B"'), run('x')]),
        ["'A'", "'B'", '2']);
});

test('variables arrive with the cell, nested and with Unicode', async () => {
    const data = [{ name: 'Zoë 😀', scores: [95, null, true] }];
    assert.equal(await run('data[0]["name"], data[0]["scores"]', { data }), "('Zoë 😀', [95, None, True])");
});

test('a Python that cannot start fails at once', async () => {
    assert.match((await run('1', {}, '/no/such/python'))!, /^failed: Cannot start Python "\/no\/such\/python"/);
    assert.match((await run('1', {}, 'a\0b'))!, /^failed: Cannot start Python/);
    assert.match((await run('1', {}, '/bin/ls'))!, /^failed: Python exited with code/);
    assert.equal(await run('1'), '1');
});

test('a cell cannot break the protocol', async () => {
    assert.equal(await run('import os, sys; os.write(1, b\'{"cell_id": "1"}\\n\'); "ok"'), "'ok'");
    assert.equal(await run('sys.exit(3)'), 'SystemExit: 3');
    assert.equal(await run('input()'), 'EOFError: EOF when reading a line');
    assert.equal(await run('class E(Exception):\n  def __str__(self): raise ValueError()\nraise E()'),
        'E: <message could not be shown>');
    assert.equal(await run('pid = os.fork()\nif pid == 0: sys.exit(1)\nos.waitpid(pid, 0); "parent"'), "'parent'");
    assert.equal(await run('"next"'), "'next'");
});

for (const code of ['time.sleep(30)', 'os.system("sleep 30")', 'subprocess.run(["sleep", "30"])', 'asyncio.run(asyncio.sleep(30))']) {
    test(`interrupt ends ${code}, cancels the queue and keeps variables`, async () => {
        await run('import asyncio, os, subprocess, time; kept = 1');
        const cells = [start(`print("before")\n${code}`), start('"queued"')];
        await sleep(300);
        kernel.interrupt();
        const [running, queued] = await Promise.all(cells);
        if (!running.ok) { throw new Error(running.message); }
        assert.equal(running.result.stdout, 'before\n');
        if (!code.startsWith('os.system')) {     // which returns the signal instead of raising
            assert.equal(running.result.error?.type, 'KeyboardInterrupt');
        }
        assert.equal(shown(queued), 'failed: Not run: execution was interrupted');
        assert.equal(await run('kept'), '1');
    });
}

test('a crash settles all cells although a thread is alive, and the next cell gets a new kernel', async () => {
    await run('import os, threading, time; threading.Thread(target=time.sleep, args=(30,)).start()');
    assert.deepEqual(await Promise.all([run('os._exit(4)'), run('1')]),
        ['failed: Python exited with code 4', 'failed: Python exited with code 4']);
    assert.equal(await run('"os" in globals()'), 'False');
});

test('stop settles the cell at once and runs exit hooks before the next kernel starts', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'zef-kernel-'));
    const file = path.join(folder, 'hook');
    try {
        await run(`import atexit, os, threading, time
atexit.register(lambda: (time.sleep(0.3), open(${JSON.stringify(file)}, "w").close()))
threading.Thread(target=time.sleep, args=(30,)).start()`);
        const cell = run('time.sleep(30)');
        await sleep(300);
        kernel.stop('Kernel was restarted');
        assert.equal(await cell, 'failed: Kernel was restarted');
        assert(!existsSync(file));
        assert.equal(await run(`import os; os.path.exists(${JSON.stringify(file)})`), 'True');
    } finally {
        rmSync(folder, { recursive: true });
    }
});

test('a cell that ignores the interrupt is killed by stop', async () => {
    const cell = run('import time\nwhile True:\n  try: time.sleep(30)\n  except KeyboardInterrupt: pass');
    await sleep(500);
    await kernel.stop('Kernel was restarted');
    assert.equal(await cell, 'failed: Kernel was restarted');
    assert.equal(kernel.session.proc, null);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseZenEntityToJson } from '../src/zenEntityRenderer';

// Uses the installed zef CLI.
test('Zen literals are parsed as data', async () => {
    assert.deepEqual(await parseZenEntityToJson(`ET.Card(title='it\\'s "quoted" 🍃', shown=true, note=null, items=[1, 2.5])`),
        { __type: 'ET.Card', title: `it's "quoted" 🍃`, shown: true, note: null, items: [1, 2.5] });
    assert.equal((await parseZenEntityToJson(`Graph([ET.A('a', name='x')])`))?.__type, 'Graph');
});

test('nothing in a zef block is evaluated', async () => {
    for (const source of [
        'ET.A(x=(FX.CurrentTime() | run))',
        'ET.A(x=1) | insert("y", 2) | collect',
        `ET.A(x=__import__('os').getpid())`,
        'Graph([ET.A(x=(FX.CurrentTime() | run))])',
        `Graph([])); print('x'); (([])`,
    ]) {
        assert.equal(await parseZenEntityToJson(source), null, source);
    }
});

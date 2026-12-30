import assert from 'node:assert/strict';
import test from 'node:test';
import { relocateBlock } from '../src/relocateBlock';

const document = (...codes: string[]) => codes.map((code, index) => ({ blockId: index + 1, code, language: 'python' }));
const found = (codes: string[], id: number, code: string, language = 'python') =>
    relocateBlock(document(...codes), id, code, language)?.blockId ?? null;

test('finds the block that ran, or nothing', () => {
    assert.equal(found(['a', 'b'], 2, 'b'), 2);                     // unchanged
    assert.equal(found(['new', 'a', 'b'], 2, 'b'), 3);              // a block was added above
    assert.equal(found(['a', 'b + 1'], 2, 'b'), null);              // edited
    assert.equal(found(['a'], 2, 'b'), null);                       // deleted
    assert.equal(found(['b', 'b'], 2, 'b'), 2);                     // a twin exists, same place
    assert.equal(found(['b', 'new', 'b'], 2, 'b'), null);           // a twin exists, ambiguous
    assert.equal(found(['if a:\r\n\t  b'], 1, 'if a:\n  b\n'), 1);  // line endings and indentation
    assert.equal(found(['b'], 1, 'b', 'PY'), 1);                    // another name for the language
    assert.equal(found(['b'], 1, 'b', 'rust'), null);
});

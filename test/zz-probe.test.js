import test from 'node:test';
import assert from 'node:assert';
test('ci failure probe', () => assert.equal(1, 2, 'deliberate failure to prove CI goes red; reverted in the next commit'));

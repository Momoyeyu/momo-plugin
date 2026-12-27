import test from 'node:test';
import assert from 'node:assert/strict';
import {qqOperationParams} from '../src/qq-operations.mjs';

for (const peerId of ['20002', 'group:30003']) {
  test('merged record paths stay scoped in ' + peerId, () => {
    const base = {peerId, messageId:'90301'};
    const root = {...base, forwardElementId:'merge_abc'};
    const file = {...base, elementId:'8'};
    const accept = (op, params) => assert.deepEqual(qqOperationParams(op, params), params);
    const deny = (op, params) => assert.throws(() => qqOperationParams(op, params), {code:'INPUT'});
    accept('history.list', root);
    accept('media.fetch', file);
    for (let depth = 1; depth <= 4; depth++) {
      const forwardPath = Array.from({length:depth}, (_, i) => 9999 - i);
      (depth <= 3 ? accept : deny)('history.list', {...root, forwardPath, forwardOffset:9999});
      accept('media.fetch', {...root, ...file, forwardPath});
    }
    deny('media.fetch', {...root, ...file});
    for (const path of [[], [false], [-1], [2.5], ['0'], [10000], [0,1,2,3,4], null, {}]) {
      deny('history.list', {...root, forwardPath:path});
      deny('media.fetch', {...root, ...file, forwardPath:path});
    }
    for (const [operation, input] of [['history.list', base], ['media.fetch', file]]) {
      deny(operation, {...input, forwardPath:[0]});
      for (const extra of [{partOffset:0}, {beforeMessageId:'1'}, {messageSequence:'1'}, {resid:'raw'},
          {forwardElementId:'not/a/reference'}, {messageId:''}]) {
        deny(operation, {...root, ...input, forwardPath:[0], ...extra});
      }
    }
    for (const forwardOffset of [-1, 10000, true, '1']) deny('history.list', {...root, forwardOffset});
  });
}

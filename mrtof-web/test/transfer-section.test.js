import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server.js';
import {transferReadbackText, stepTransferChannel} from '../public/transfer-section.js';

test('Transfer readbacks preserve zero and leave unavailable values blank', () => {
  assert.equal(transferReadbackText(0), '0.00 V');
  assert.equal(transferReadbackText(-12.345), '-12.35 V');
  for (const value of [null, undefined, NaN, Infinity, '', '12']) assert.equal(transferReadbackText(value), '');
});

test('Transfer assets are available from the application server', async () => {
  const server = createApp({live:false});
  const handler = server.listeners('request')[0];
  for (const path of ['/transfer-section.js', '/transfer-section.css']) {
    const response = {};
    await handler({method:'GET',url:path,headers:{host:'localhost'}}, {
      writeHead(status, headers) { Object.assign(response, {status, headers}); },
      end(body) { response.body = body; },
    });
    assert.equal(response.status, 200, path);
    assert.ok(response.body.length > 0);
    assert.equal(response.headers['Content-Type'], path.endsWith('.js') ? 'text/javascript' : 'text/css');
  }
});

test('Transfer channel arrows step at the caret and stop at zero', () => {
  assert.deepEqual(stepTransferChannel('23', 1, 1), {value:'33', caret:1});
  assert.deepEqual(stepTransferChannel('99', 2, 1), {value:'100', caret:3});
  assert.deepEqual(stepTransferChannel('0', 1, -1), {value:'0', caret:1});
  assert.deepEqual(stepTransferChannel('', 0, 1), {value:'1', caret:1});
});

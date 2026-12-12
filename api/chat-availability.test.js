'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const chat = require('./chat');

test('lastPreview keeps recall and image placeholders', () => {
  assert.equal(chat.lastPreview(null), '');
  assert.equal(chat.lastPreview({ deleted_at: '2020-01-01', body: 'x', image_id: 1 }), '[已撤回]');
  assert.equal(chat.lastPreview({ body: '  hi  ', image_id: null, deleted_at: null }), 'hi');
  assert.equal(chat.lastPreview({ body: '   ', image_id: 4, deleted_at: null }), '[图片]');
  assert.equal(chat.lastPreview({ body: null, image_id: null, deleted_at: null }), '');
});

test('room list sql matches access gates and stays on known tables', () => {
  const love = chat.roomListSql('love');
  assert.match(love, /FROM weekly_match_pairs p/);
  assert.match(love, /verified_students/);
  assert.match(love, /daily_blocks/);
  assert.match(love, /weekly_match_bans/);
  assert.match(love, /status='connected'/);
  assert.match(love, /p\.a_id<>p\.b_id/);
  assert.equal(love.includes('friend_cards'), false);
  assert.equal((love.match(/\?/g) || []).length, 5);
  const buddy = chat.roomListSql('buddy');
  assert.match(buddy, /FROM friend_card_pairs p/);
  assert.match(buddy, /friend_cards/);
  assert.equal(chat.roomListSql('nope'), '');
});

test('listRooms batches messages and skips a hidden room with no newer message', async () => {
  const calls = [];
  const c = {
    async execute(sql) {
      calls.push(sql);
      if (sql.includes('user_chat_hidden')) return [[{ mode: 'love', pair_id: 1, hidden_at: '2099-01-01 00:00:00' }]];
      if (sql.includes('status NOT IN')) return [[]];
      if (sql.includes("status='connected'") && sql.includes('weekly_match_pairs')) {
        return [[{ id: 1, name: '甲' }, { id: 2, name: '乙' }]];
      }
      if (sql.includes("status='connected'")) return [[]];
      if (sql.includes('MAX(id)')) {
        return [[
          { pair_id: 1, id: 10, body: 'old', image_id: null, deleted_at: null, created_at: '2020-01-01 00:00:00' },
          { pair_id: 2, id: 11, body: '', image_id: 5, deleted_at: null, created_at: '2024-01-01 00:00:00' }
        ]];
      }
      if (sql.includes('COUNT(*)')) return [[{ pair_id: 2, unread: 3 }]];
      return [[]];
    }
  };
  const out = await chat.listRooms(c, 7);
  assert.equal(out.rooms.length, 1);
  assert.deepEqual(out.rooms[0], {
    mode: 'love', pair_id: 2, name: '乙', unread: 3, last_id: 11, last_preview: '[图片]', updated_at: '2024-01-01 00:00:00'
  });
  assert.equal(out.unread, 3);
  assert.deepEqual(out.archived, []);
  assert.ok(calls.length <= 12, 'queries=' + calls.length);
  assert.equal(calls.filter(sql => sql.includes('user_chat_messages')).length, 2);
});

test('client reconnects on online and keeps a failed image send', () => {
  const web = path.join(__dirname, '..', 'web');
  const js = fs.readFileSync(path.join(web, 'chat.js'), 'utf8');
  assert.match(js, /addEventListener\('online'/);
  assert.match(js, /addEventListener\('pageshow'/);
  assert.match(js, /AbortSignal\.timeout\(20000\)/);
  assert.match(js, /deliverPendingImage/);
  assert.match(js, /kickReconnect/);
  const pay = fs.readFileSync(path.join(web, 'pay.js'), 'utf8');
  assert.match(pay, /document\.hidden/);
  assert.match(pay, /addEventListener\('online'/);
  const pool = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.equal(pool.includes('acquireTimeout'), false);
  assert.equal(/^\s*timeout:/m.test(pool), false);
});

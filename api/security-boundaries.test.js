'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sameSitePath } = require('./announce-store');
const { paidAmountMatches } = require('./pay');

test('sameSitePath keeps in-app paths and drops off-site links', () => {
  assert.equal(sameSitePath('/notifications'), '/notifications');
  assert.equal(sameSitePath('/app-survey?id=12'), '/app-survey?id=12');
  assert.equal(sameSitePath('/chat?mode=love&pair=3'), '/chat?mode=love&pair=3');
  assert.equal(sameSitePath('https://evil.example'), '');
  assert.equal(sameSitePath('//evil.example'), '');
  assert.equal(sameSitePath('/\\evil.example'), '');
  assert.equal(sameSitePath('javascript:alert(1)'), '');
  assert.equal(sameSitePath('/foo\nbar'), '');
});

test('paidAmountMatches requires the callback amount to equal the order', () => {
  assert.equal(paidAmountMatches(100, { event: 'payment.succeeded' }), true);
  assert.equal(paidAmountMatches(100, { amount_cents: 100 }), true);
  assert.equal(paidAmountMatches(100, { amount_cents: '100' }), true);
  assert.equal(paidAmountMatches(100, { amount_cents: null }), true);
  assert.equal(paidAmountMatches(100, { amount_cents: 50 }), false);
  assert.equal(paidAmountMatches(100, { amount_cents: 100.5 }), false);
});

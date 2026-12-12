const test = require('node:test');
const assert = require('node:assert/strict');

test('Google Sheets links keep the document and numeric sheet tab while dropping unrelated URL data', async () => {
  const { googleSheetUrl } = await import('../fhub/sheets.mjs');
  const root = 'https://docs.google.com/spreadsheets/d/Abcd-123456789xyz';
  assert.equal(googleSheetUrl(root + '/view?usp=sharing&gid=123&token=ignore'), root + '/edit#gid=123');
  assert.equal(googleSheetUrl(root + '#gid=987'), root + '/edit#gid=987');
  assert.equal(googleSheetUrl(root + '/edit?gid=abc#other'), root + '/edit');
});

test('Google Sheets shortcut rejects non-Sheets and disguised destinations', async () => {
  const { googleSheetUrl } = await import('../fhub/sheets.mjs');
  for (const url of [
    'http://docs.google.com/spreadsheets/d/Abcd-123456789xyz/edit',
    'https://docs.google.com.evil.example/spreadsheets/d/Abcd-123456789xyz/edit',
    'https://name@docs.google.com/spreadsheets/d/Abcd-123456789xyz/edit',
    'https://docs.google.com:444/spreadsheets/d/Abcd-123456789xyz/edit',
    'https://docs.google.com/document/d/Abcd-123456789xyz/edit',
    'https://docs.google.com/spreadsheets/d/%2Fredirect%3Furl=hijack/edit',
    'javascript:alert(1)',
  ]) assert.equal(googleSheetUrl(url), null, url);
});

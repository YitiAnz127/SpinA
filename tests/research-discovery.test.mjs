import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverResearchLiterature } from '../src/research/literature-discovery.ts';

const response = items => Response.json({ status: 'ok', message: { items } });

test('only public bibliographic fields leave the adapter, excluding known and duplicate DOIs', async () => {
  let requests = 0;
  const result = await discoverResearchLiterature('  cobalt   ferrite  ', ['https://dx.doi.org/10.5555%2FOLD'], {
    limit: 2,
    fetch: async (input, init) => {
      const url = new URL(input);
      requests++;
      assert.equal(url.origin + url.pathname, 'https://api.crossref.org/works');
      assert.equal(url.searchParams.get('query.bibliographic'), 'cobalt ferrite');
      assert.equal(url.searchParams.get('filter'), 'type:journal-article,type:proceedings-article,type:posted-content');
      assert.doesNotMatch(url.searchParams.get('select'), /abstract|reference|author/);
      assert.ok(Number(url.searchParams.get('rows')) <= 40);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return response([
        { DOI: '10.5555/Old', title: ['Known'] },
        { DOI: '10.5555/One', title: ['Co<sub>3</sub>O<sub>4</sub>  &amp;  NiO'], 'container-title': ['Materials   Test'], published: { 'date-parts': [[2021, 2]] }, abstract: 'This is not evidence.', URL: 'https://untrusted.invalid/paper' },
        { DOI: 'doi:10.5555/ONE', title: ['Duplicate'] },
        { DOI: '10.5555/TWO#tag', title: ['  New   result  '], issued: { 'date-parts': [[2019]] } },
        { DOI: '10.5555/extra', title: ['Over limit'] },
      ]);
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(result, { query: 'cobalt ferrite', source: 'crossref', candidates: [
    { doi: '10.5555/one', title: 'Co3O4 & NiO', journal: 'Materials Test', year: 2021, url: 'https://doi.org/10.5555/one' },
    { doi: '10.5555/two#tag', title: 'New result', journal: null, year: 2019, url: 'https://doi.org/10.5555/two%23tag' },
  ] });
});

test('missing publication fields stay unknown and unusable items are omitted', async () => {
  const result = await discoverResearchLiterature('spinel', [], { fetch: async () => response([
    null, { DOI: 'not-a-doi', title: ['Wrong'] }, { DOI: '10.5555/empty', title: [''] },
    { DOI: '10.5555/valid', title: ['&#x3b2;-spinel'], created: { 'date-parts': [[2026]] } },
  ]) });
  assert.deepEqual(result.candidates, [
    { doi: '10.5555/valid', title: 'β-spinel', journal: null, year: null, url: 'https://doi.org/10.5555/valid' },
  ]);
});

test('rate limiting, upstream errors and malformed responses cannot become empty searches', async () => {
  for (const [reply, error] of [
    [new Response(null, { status: 429, headers: { 'Retry-After': '12' } }), /429.*12/],
    [new Response(null, { status: 503 }), /503/],
    [new Response('not json'), /JSON/],
    [Response.json({ status: 'ok', message: {} }), /结构/],
  ]) {
    await assert.rejects(discoverResearchLiterature('spinel', [], { fetch: async () => reply }), error);
  }
  await assert.rejects(discoverResearchLiterature('spinel', [], { fetch: async () => { throw new TypeError('offline'); } }), /Crossref/);
});

test('invalid or cancelled requests never issue a search and in-flight cancellation propagates', async () => {
  const calls = { fetch: async () => { assert.fail('unexpected HTTP request'); } };
  await assert.rejects(discoverResearchLiterature('   ', [], calls), /检索词/);
  await assert.rejects(discoverResearchLiterature('q', [], { ...calls, limit: 1000 }), /limit/);
  const controller = new AbortController();
  const reason = new Error('stopped');
  controller.abort(reason);
  await assert.rejects(discoverResearchLiterature('spinel', [], { ...calls, signal: controller.signal }), error => error === reason);
  const mid = new AbortController();
  let activeSignal;
  const promise = discoverResearchLiterature('spinel', [], { signal: mid.signal, fetch: (_, init) => {
    activeSignal = init.signal;
    return new Promise((_, reject) => activeSignal.addEventListener('abort', () => reject(activeSignal.reason), { once: true }));
  } });
  mid.abort(reason);
  await assert.rejects(promise, error => error === reason);
  assert.equal(activeSignal.aborted, true);
});

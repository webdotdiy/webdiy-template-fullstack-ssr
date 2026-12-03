// ownOrigin's preview-token rule, checked on the template's own src/server/same-origin.ts.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// WebDIY's preview proxy never forwards a request whose query holds `webdiy-token`, so one that reaches the box
// with it came straight to the box, and ownOrigin reads no forwarded host for it. The token can sit in another
// query value, percent-encoded one or more levels deep, and split by a tab, a line feed or a carriage return,
// which a URL parser drops when the app reads that value as a URL: each is still a token here.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BOX = 'http://5173-ibox0000000000000000.e2b.app';
const PREVIEW = 'preview--check-app.website.diy';
const PUBLISHED = 'https://check.example';

async function loadSameOrigin() {
  const { default: ts } = await import(
    pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href
  );
  const out = ts.transpileModule(
    fs.readFileSync(path.join(ROOT, 'src/server/same-origin.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  );

  return import(`data:text/javascript;base64,${Buffer.from(out.outputText).toString('base64')}`);
}

const { ownOrigin } = await loadSameOrigin();

/** ownOrigin of a request to `base` + `pathAndQuery`, as the box receives it from WebDIY's preview proxy. */
function inBox(pathAndQuery, base = BOX) {
  return ownOrigin(
    new Request(`${base}${pathAndQuery}`, {
      headers: { 'x-webdiy-forwarded-host': PREVIEW, 'x-forwarded-host': new URL(base).host },
    }),
  );
}

describe("ownOrigin and a preview token in the query: the box's own origin, never the forwarded host", () => {
  test('a query without a token: the preview, also when a value is encoded one or two levels deep', () => {
    for (const q of [
      '',
      '?next=%2Freset',
      '?next=%2Freset%3Fa%3D1',
      '?next=%252Freset%253Fa%253D1',
      '?q=a%09b%0Ac%0Dd',
    ]) {
      assert.equal(inBox(`/reset${q}`), `https://${PREVIEW}`, q);
    }
  });

  test('a token as its own name, or nested in another value: the box', () => {
    for (const q of [
      '?webdiy-token=x',
      '?WebDIY-Token=x',
      '?a=1&webdiy-token=x',
      '?next=%2Freset%3Fwebdiy-token%3Dx',
      '?next=%252Freset%253Fwebdiy-token%253Dx',
    ]) {
      assert.equal(inBox(`/reset${q}`), BOX, q);
    }
  });

  test('a nested token split by a tab, a line feed or a carriage return is still a token', () => {
    for (const split of ['%09', '%0A', '%0D', '%0d%0a', '%09%09']) {
      const once = `?next=%2Freset%3Fwebdiy-to${split}ken%3Dx`;
      assert.equal(inBox(`/reset${once}`), BOX, once);

      // Two levels deep: the split appears only once the value has been decoded twice.
      const twice = `?next=%252Freset%253Fwebdiy-to${split.replaceAll('%', '%25')}ken%253Dx`;
      assert.equal(inBox(`/reset${twice}`), BOX, twice);
    }
  });

  test('on the published host neither header is read, with or without a token', () => {
    for (const q of ['', '?next=%2Freset%3Fwebdiy-to%09ken%3Dx']) {
      assert.equal(inBox(`/reset${q}`, PUBLISHED), PUBLISHED, q);
    }
  });
});

import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { aemEds, detectAdapter, nextContentful, awsLambdaCdk } from '../config';
import { enumerate } from '../enumerate';
import { buildUnits } from '../graph';
import rules, { rulesForStack } from '../patterns';
import { mapEslintRule } from '../eslintMap';

const FIXTURE = join(__dirname, 'fixtures', 'aem-eds');

describe('aemEds.detect', () => {
  it('matches a repo with scripts/aem.js and blocks/', () => {
    expect(aemEds.detect(FIXTURE)).toBe(true);
  });

  it('does not match a repo that merely has a scripts/ dir or a blocks/ dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-aem-'));
    mkdirSync(join(dir, 'blocks'));
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'build.js'), '');
    expect(aemEds.detect(dir)).toBe(false);
  });

  it('is selected by detectAdapter for an EDS repo that has a package.json but no next/aws deps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cqa-aem-'));
    mkdirSync(join(dir, 'blocks'));
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'aem.js'), '');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { eslint: '10.5.0' } }));
    expect(detectAdapter(dir)).toBe(aemEds);
    expect(nextContentful.detect(dir)).toBe(false);
    expect(awsLambdaCdk.detect(dir)).toBe(false);
  });
});

describe('aem-eds enumerate + graph', () => {
  const { files } = enumerate(FIXTURE, aemEds);
  const byPath = new Map(files.map((f) => [f.path, f]));

  it('treats blocks/<n>/<n>.js and scripts/scripts.js as entries', () => {
    expect(byPath.get('blocks/hero/hero.js')?.role).toBe('entry');
    expect(byPath.get('blocks/cards/cards.js')?.role).toBe('entry');
    expect(byPath.get('scripts/scripts.js')?.role).toBe('entry');
    // a block's helper is plain source, not an entry
    expect(byPath.get('blocks/hero/hero-helper.js')?.role).toBe('source');
  });

  it('excludes vendored libraries and the pipeline’s own output, but reviews tooling config, importer scripts and hidden config', () => {
    expect(byPath.get('scripts/aem.js')?.scanned).toBe(false);
    expect(byPath.get('scripts/jquery.min.js')?.scanned).toBe(false);
    // review-everything: authored tooling and dotfile config are in scope
    expect(byPath.get('.eslintrc.js')?.scanned).toBe(true);
    expect(byPath.get('tools/importer/import-home.js')?.scanned).toBe(true);
    expect(byPath.get('.claude/scratch.js')?.scanned).toBe(true);
    // CQA's own output directory is never reviewed
    expect([...byPath.keys()].some((p) => p.startsWith('.claude/cqa/'))).toBe(false);
  });

  it('records what kind each reviewed file is', () => {
    expect(byPath.get('head.html')?.kind).toBe('markup');
    expect(byPath.get('blocks/hero/hero.js')?.kind).toBe('code');
  });

  it('follows ./x.js imports (no tsconfig), so a helper joins its block and only the stray file is an orphan', () => {
    const { units, orphans } = buildUnits(FIXTURE, aemEds, files);
    expect(orphans).toEqual(['blocks/unused-helper/stray.js']);
    const heroUnit = units.find((u) => u.files.includes('blocks/hero/hero.js'))!;
    expect(heroUnit.files).toContain('blocks/hero/hero-helper.js');
  });
});

describe('aem-eds pattern rules', () => {
  const byId = new Map(rules.map((r) => [r.id, r]));

  it('only apply to the aem-eds stack', () => {
    const aemIds = rules.filter((r) => r.id.startsWith('aem.')).map((r) => r.id);
    expect(aemIds.length).toBeGreaterThan(0);
    for (const id of aemIds) {
      expect(rulesForStack(rules, 'aem-eds').map((r) => r.id)).toContain(id);
      expect(rulesForStack(rules, 'next-contentful').map((r) => r.id)).not.toContain(id);
      expect(rulesForStack(rules, 'aws-lambda-cdk').map((r) => r.id)).not.toContain(id);
    }
  });

  it('flags a relative import missing its extension, but not .js/.json/.css or bare packages', () => {
    const r = byId.get('aem.import-missing-extension')!;
    expect(r.regex.test("import { a } from './utils';")).toBe(true);
    expect(r.regex.test("import { a } from '../../scripts/aem';")).toBe(true);
    expect(r.regex.test("const m = await import('./mod');")).toBe(true);
    expect(r.regex.test("import { a } from './utils.js';")).toBe(false);
    expect(r.regex.test("import data from './data.json';")).toBe(false);
    expect(r.regex.test("import { a } from 'lodash';")).toBe(false);
  });

  it('flags document.write', () => {
    const r = byId.get('aem.document-write')!;
    expect(r.regex.test('document.write("<b>x</b>")')).toBe(true);
    expect(r.regex.test('document.writeln(x)')).toBe(true);
    expect(r.regex.test('document.createElement("p")')).toBe(false);
  });

  it('flags hardcoded aem.page/aem.live hosts only', () => {
    const r = byId.get('aem.hardcoded-env-host')!;
    expect(r.regex.test("fetch('https://main--site--org.aem.live/query-index.json')")).toBe(true);
    expect(r.regex.test("const u = 'https://main--site--org.hlx.page/x'")).toBe(true);
    expect(r.regex.test("fetch('/query-index.json')")).toBe(false);
    expect(r.regex.test("fetch('https://www.example.com/x')")).toBe(false);
  });

  it('flags target=_blank only when noopener is absent on the line', () => {
    const r = byId.get('aem.target-blank-no-noopener')!;
    expect(r.regex.test('a.target = "_blank";')).toBe(true);
    expect(r.regex.test('<a target="_blank" href="x">')).toBe(true);
    expect(r.regex.test('<a target="_blank" rel="noopener noreferrer" href="x">')).toBe(false);
  });

  it('flags postMessage with a wildcard origin', () => {
    const r = byId.get('aem.postmessage-wildcard-origin')!;
    expect(r.regex.test("window.parent.postMessage({ a: 1 }, '*')")).toBe(true);
    expect(r.regex.test('window.parent.postMessage(msg, origin)')).toBe(false);
  });

  it('flags a scroll listener without options, not one with passive', () => {
    const r = byId.get('aem.addeventlistener-no-passive-scroll')!;
    expect(r.regex.test("window.addEventListener('scroll', onScroll)")).toBe(true);
    expect(r.regex.test("window.addEventListener('scroll', onScroll, { passive: true })")).toBe(false);
    expect(r.regex.test("el.addEventListener('click', onClick)")).toBe(false);
  });
});

describe('eslint rule mapping for the EDS plugin set', () => {
  it('maps secure-coding/* to Security and xwalk/* to Reliability', () => {
    expect(mapEslintRule('secure-coding/no-unsafe-regex-construction', 2)).toEqual({ dimension: 'Security', severity: 'High' });
    expect(mapEslintRule('browser-security/no-innerhtml', 2).dimension).toBe('Security');
    expect(mapEslintRule('xwalk/max-cells', 2)).toEqual({ dimension: 'Reliability', severity: 'Medium' });
  });
});

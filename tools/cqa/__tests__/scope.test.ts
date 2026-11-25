import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { enumerate } from '../enumerate';
import { buildUnits, orphanEligible, withSameDirectoryEdges } from '../graph';
import { classifyKind, hasPrivateKeyMaterial, isEnvOrSecretFile, looksBinary, MAX_FILE_BYTES, skipStillApplies, universalExclusion } from '../scope';
import rules, { redactSecretValues, ruleAppliesToKind } from '../patterns';
import { collectRegex } from '../collectors';
import type { AdapterConfig } from '../config';

describe('classifyKind', () => {
  it('sorts files into the kinds the review passes treat differently', () => {
    expect(classifyKind('src/a.ts')).toBe('code');
    expect(classifyKind('src/a.test.tsx')).toBe('code');
    expect(classifyKind('blocks/x/x.css')).toBe('style');
    expect(classifyKind('src/a.module.scss')).toBe('style');
    expect(classifyKind('head.html')).toBe('markup');
    expect(classifyKind('deploy.sh')).toBe('script');
    expect(classifyKind('package.json')).toBe('config');
    expect(classifyKind('cdk.json')).toBe('config');
    expect(classifyKind('.eslintrc')).toBe('config');
    expect(classifyKind('Dockerfile')).toBe('config');
    expect(classifyKind('README.md')).toBe('docs');
    expect(classifyKind('urls.csv')).toBe('text');
  });

  it('classifies pipeline definitions as ci before the generic yaml/json rule', () => {
    expect(classifyKind('.github/workflows/ci.yml')).toBe('ci');
    expect(classifyKind('.github/dependabot.yml')).toBe('ci');
    expect(classifyKind('.github/CODEOWNERS')).toBe('ci');
    expect(classifyKind('.gitlab-ci.yml')).toBe('ci');
    expect(classifyKind('azure-pipelines.yml')).toBe('ci');
    expect(classifyKind('packages/api/Jenkinsfile')).toBe('ci');
    expect(classifyKind('config/app.yml')).toBe('config');
  });
});

describe('isEnvOrSecretFile', () => {
  it.each([
    '.env',
    '.env.local',
    '.env.production',
    '.env.example',
    'apps/web/.env.qa',
    'prod.env',
    'id_rsa',
    'keys/server.pem',
    'tls/private.key',
    'credentials.json',
    'config/secrets.yml',
    '.npmrc',
    'infra/terraform.tfvars',
    '.aws/credentials',
    'gcp/service-account-prod.json',
    'local.settings.json',
  ])('treats %s as an env or secret file', (p) => {
    expect(isEnvOrSecretFile(p)).toBe(true);
  });

  it.each([
    'src/secrets.ts',
    'src/credentials.ts',
    'src/environment.ts',
    'src/env.ts',
    'src/key.ts',
    'docs/keys.md',
    'config/environment.json',
    'blocks/secret-santa/secret-santa.js',
    'package.json',
    '.github/workflows/ci.yml',
  ])('keeps %s reviewable (code or config that merely has a similar name)', (p) => {
    expect(isEnvOrSecretFile(p)).toBe(false);
  });
});

describe('universalExclusion', () => {
  it('excludes non-authored files with a reason', () => {
    expect(universalExclusion('node_modules/a/index.js', 10)).toMatch(/dependency/);
    expect(universalExclusion('package-lock.json', 10)).toMatch(/lockfile/);
    expect(universalExclusion('img/logo.png', 10)).toMatch(/binary/);
    expect(universalExclusion('icons/arrow.svg', 10)).toMatch(/vector/);
    expect(universalExclusion('scripts/lib.min.js', 10)).toMatch(/minified/);
    expect(universalExclusion('LICENSE', 10)).toMatch(/license/);
    expect(universalExclusion('data/big.json', MAX_FILE_BYTES + 1)).toMatch(/larger than/);
    expect(universalExclusion('.claude/cqa/manifest.json', 10)).toMatch(/pipeline output/);
    expect(universalExclusion('.claude/cqa.bak-2026-11-25/report.html', 10)).toMatch(/pipeline output/);
  });

  it('keeps authored files, including hidden config and files named like excluded ones', () => {
    for (const p of ['.github/workflows/ci.yml', '.claude/settings.json', '.husky/pre-commit', 'src/notice.ts', 'src/license-banner.ts', 'blocks/x/x.css', 'README.md']) {
      expect(universalExclusion(p, 100)).toBeNull();
    }
  });

  it('reports env and secret files as never read', () => {
    expect(universalExclusion('.env', 5)).toMatch(/never read/);
  });
});

describe('content checks', () => {
  it('spots private key blocks in an innocuously named file', () => {
    expect(hasPrivateKeyMaterial('x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE...')).toBe(true);
    expect(hasPrivateKeyMaterial('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe(true);
    expect(hasPrivateKeyMaterial('-----BEGIN PUBLIC KEY-----')).toBe(false);
    expect(hasPrivateKeyMaterial('const a = 1;')).toBe(false);
  });
  it('detects binary content by NUL bytes', () => {
    expect(looksBinary(Buffer.from([0x89, 0x50, 0x00, 0x47]))).toBe(true);
    expect(looksBinary(Buffer.from('plain text'))).toBe(false);
  });
});

describe('skipStillApplies', () => {
  it('stops applying adapter skips that describe authored files, keeps the rest', () => {
    for (const r of ['test file', 'storybook story', 'test mock', 'mock api infra', 'tooling config', 'tooling/hidden directory (.git)', 'non-runtime (docs)', 'content-migration tooling (x)']) {
      expect(skipStillApplies(r)).toBe(false);
    }
    for (const r of ['dependency', 'build output', 'codegen output (never edited)', 'vendored minified library', 'nested workspace — reviewed independently', 'type declaration', 'static asset']) {
      expect(skipStillApplies(r)).toBe(true);
    }
  });
});

describe('secret redaction and the new rules', () => {
  const byId = new Map(rules.map((r) => [r.id, r]));

  it('masks credential values but keeps the key so the finding is recognisable', () => {
    expect(redactSecretValues("const apiKey = 'sk_live_abcdef1234567890';")).toBe("const apiKey = '[REDACTED]';");
    expect(redactSecretValues('password: hunter2hunter2hunter2')).toBe('password: [REDACTED]');
    expect(redactSecretValues('token: ${{ secrets.TOKEN }}')).toBe('token: ${{ secrets.TOKEN }}');
  });

  it('never copies a literal credential into the candidate snippet or its id', () => {
    const secret = 'sk_live_abcdef1234567890';
    const texts = new Map([['src/c.ts', `export const apiKey = '${secret}';\n`], ['deploy/app.yml', 'password: hunter2hunter2hunter2\n']]);
    const found = collectRegex(
      '/nowhere',
      [
        { path: 'src/c.ts', role: 'source', bytes: 1, scanned: true, kind: 'code' },
        { path: 'deploy/app.yml', role: 'source', bytes: 1, scanned: true, kind: 'config' },
      ],
      rules.filter((r) => r.redact),
      texts
    );
    const blob = JSON.stringify(found.candidates);
    expect(found.candidates.length).toBeGreaterThan(0);
    expect(blob).not.toContain(secret);
    expect(blob).not.toContain('hunter2hunter2hunter2');
    expect(blob).toContain('[REDACTED]');
  });

  it('flags a third-party action pinned to a tag but not a first-party or SHA-pinned one', () => {
    const r = byId.get('ci.unpinned-third-party-action')!;
    expect(r.regex.test('      - uses: some-org/deploy-action@v2')).toBe(true);
    expect(r.regex.test('      - uses: actions/checkout@v4')).toBe(false);
    expect(r.regex.test('      - uses: some-org/deploy-action@8e5e7e5ab8b370d6c329ec480221332ada57f0ab')).toBe(false);
    expect(r.regex.test('      - uses: ./.github/actions/local')).toBe(false);
  });

  it('flags pull_request_target and untrusted context interpolation', () => {
    expect(byId.get('ci.pull-request-target')!.regex.test('on:\n  pull_request_target:')).toBe(true);
    const inj = byId.get('ci.expression-injection')!;
    expect(inj.regex.test('        run: echo "${{ github.event.pull_request.title }}"')).toBe(true);
    expect(inj.regex.test('        run: echo "${{ github.head_ref }}"')).toBe(true);
    expect(inj.regex.test('        run: echo "${{ github.sha }}"')).toBe(false);
  });

  it('flags curl piped to a shell and a long unquoted credential in YAML', () => {
    expect(byId.get('ci.curl-pipe-shell')!.regex.test('curl -fsSL https://x.sh | sudo bash')).toBe(true);
    expect(byId.get('ci.curl-pipe-shell')!.regex.test('curl -o file https://x.sh')).toBe(false);
    const cred = byId.get('ci.unquoted-credential')!;
    expect(cred.regex.test('  api_key: AbCdEf0123456789xyz')).toBe(true);
    expect(cred.regex.test('  token: ${{ secrets.NPM_TOKEN }}')).toBe(false);
  });

  it('flags !important and max-width media queries, in style files only', () => {
    expect(byId.get('css.important')!.regex.test('color: red !important;')).toBe(true);
    const mw = byId.get('css.max-width-media-query')!;
    expect(mw.regex.test('@media (max-width: 600px) {')).toBe(true);
    expect(mw.regex.test('@media (width <= 600px) {')).toBe(true);
    expect(mw.regex.test('@media (width >= 600px) {')).toBe(false);
    expect(ruleAppliesToKind(mw, 'style')).toBe(true);
    expect(ruleAppliesToKind(mw, 'code')).toBe(false);
  });
});

describe('ruleAppliesToKind', () => {
  it('defaults to code, honours explicit kinds, and "all"', () => {
    expect(ruleAppliesToKind({}, 'code')).toBe(true);
    expect(ruleAppliesToKind({}, undefined)).toBe(true);
    expect(ruleAppliesToKind({}, 'style')).toBe(false);
    expect(ruleAppliesToKind({ kinds: ['ci'] }, 'ci')).toBe(true);
    expect(ruleAppliesToKind({ kinds: ['ci'] }, 'code')).toBe(false);
    expect(ruleAppliesToKind({ kinds: 'all' }, 'docs')).toBe(true);
  });
});

function makeRepo(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'cqa-scope-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const baseCfg = {
  srcDir: 'src',
  skip: [
    { pattern: /\.test\./, reason: 'test file' },
    { pattern: /(^|\/)dist\//, reason: 'build output' },
    { pattern: /\.generated\./, reason: 'codegen output (never edited)' },
  ],
  entryMatchers: [/^\/src\/index\.ts$/],
  notMeasured: [],
};

describe('enumerate (review everything)', () => {
  const root = makeRepo({
    '.env': 'API_KEY=abc123abc123abc123',
    '.env.local': 'TOKEN=zzz',
    'config/credentials.json': '{"password":"hunter2hunter2hunter2"}',
    'id_rsa': 'not really a key',
    'notes.txt': 'see below\n-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----\n',
    '.github/workflows/ci.yml': 'name: ci\non: push\n',
    'src/index.ts': 'export const a = 1;\n',
    'src/a.test.ts': 'it("x", () => {});\n',
    'src/api.generated.ts': 'export const g = 1;\n',
    'blocks/x/x.css': '.x { color: red; }\n',
    'docs/README.md': '# Docs\n',
    'package.json': '{ "name": "x" }\n',
    'package-lock.json': '{}\n',
    'img/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    'dist/out.js': 'x\n',
    'node_modules/dep/index.js': 'x\n',
    'empty.txt': '',
  });
  const { files, coverage } = enumerate(root, baseCfg);
  const by = new Map(files.map((f) => [f.path, f]));
  const reviewed = files.filter((f) => f.scanned).map((f) => f.path).sort();

  it('reviews source, tests, styles, CI workflows, config and docs from the whole repo, not just srcDir', () => {
    expect(reviewed).toEqual(['.github/workflows/ci.yml', 'blocks/x/x.css', 'docs/README.md', 'package.json', 'src/a.test.ts', 'src/index.ts']);
  });

  it('never scans env or secret files, including a key pasted into an ordinary file, and says why', () => {
    for (const p of ['.env', '.env.local', 'config/credentials.json', 'id_rsa']) {
      expect(by.get(p)?.scanned).toBe(false);
      expect(by.get(p)?.skipReason).toMatch(/never read/);
    }
    expect(by.get('notes.txt')?.scanned).toBe(false);
    expect(by.get('notes.txt')?.skipReason).toMatch(/private key/);
  });

  it('excludes generated, lockfile, binary and empty files with reasons, and prunes dependency/build dirs', () => {
    expect(by.get('src/api.generated.ts')?.skipReason).toBe('codegen output (never edited)');
    expect(by.get('package-lock.json')?.skipReason).toMatch(/lockfile/);
    expect(by.get('img/logo.png')?.skipReason).toMatch(/binary/);
    expect(by.get('empty.txt')?.skipReason).toBe('empty file');
    expect(by.has('dist/out.js')).toBe(false);
    expect(by.has('node_modules/dep/index.js')).toBe(false);
  });

  it('keeps tests as scanned files with their own role, and reports reviewed counts by kind', () => {
    expect(by.get('src/a.test.ts')?.role).toBe('test');
    expect(by.get('src/index.ts')?.role).toBe('entry');
    expect(coverage.reviewedByKind).toEqual({ ci: 1, style: 1, docs: 1, config: 1, code: 2 });
    expect(coverage.sourceFiles).toBe(6);
  });

  it('reviewAll:false keeps the old behaviour: JS/TS under srcDir only', () => {
    const legacy = enumerate(root, { ...baseCfg, reviewAll: false });
    expect(legacy.files.filter((f) => f.scanned).map((f) => f.path).sort()).toEqual(['src/index.ts']);
  });
});

describe('work units with non-code files', () => {
  const root = makeRepo({
    'src/index.ts': "import { b } from './lib/b';\nexport const a = b;\n",
    'src/lib/b.ts': 'export const b = 1;\n',
    'src/lib/b.css': '.b { margin: 0; }\n',
    'src/lib/b.json': '{}\n',
    'src/a.test.ts': "import { a } from './index';\nit('x', () => a);\n",
    'jest.config.js': 'module.exports = {};\n',
    '.github/workflows/ci.yml': 'name: ci\n',
    '.github/dependabot.yml': 'version: 2\n',
  });
  const cfg = { ...baseCfg, id: 't', detect: () => true, alias: {}, extensions: ['.ts'], charsPerToken: 4, unitTokenBudget: 12000, collectors: { regex: false, eslint: false, npmAudit: false, orphans: true, testCoverage: false }, eslintCmd: '', npmAuditCmd: '', testCoverageCmd: '', coverageSummaryPath: '', coverageThreshold: 80, versionRelevantPackages: [] } as AdapterConfig;
  const { files } = enumerate(root, cfg);
  const { units, orphans } = buildUnits(root, cfg, files);
  const unitOf = (p: string) => units.find((u) => u.files.includes(p))?.id;

  it('puts a file’s CSS and JSON in the same unit as the code beside it', () => {
    expect(unitOf('src/lib/b.css')).toBe(unitOf('src/lib/b.ts'));
    expect(unitOf('src/lib/b.json')).toBe(unitOf('src/lib/b.ts'));
  });

  it('gives every reviewed file a unit, including CI workflows and root config', () => {
    for (const f of files.filter((x) => x.scanned)) expect(unitOf(f.path)).toBeDefined();
    expect(unitOf('.github/workflows/ci.yml')).toBe(unitOf('.github/dependabot.yml'));
  });

  it('never reports tests, config, or non-code files as orphans', () => {
    expect(orphans).toEqual([]);
  });

  it('does not turn the synthetic same-directory glue into cross-unit import edges', () => {
    const edges = units.flatMap((u) => u.crossClusterEdges ?? []);
    for (const e of edges) expect(e.from.endsWith('.ts') || e.from.endsWith('.js')).toBe(true);
    expect(edges.some((e) => e.from.endsWith('.css') || e.to.endsWith('.css'))).toBe(false);
  });
});

describe('graph helpers', () => {
  it('chains non-code files through to the directory’s first code file with fan-in of one', () => {
    const adj = new Map<string, string[]>([['d/a.js', []]]);
    const out = withSameDirectoryEdges(adj, [
      { path: 'd/a.js', kind: 'code' },
      { path: 'd/a.css', kind: 'style' },
      { path: 'd/b.css', kind: 'style' },
    ]);
    expect(out.get('d/a.css')).toEqual(['d/b.css']);
    expect(out.get('d/b.css')).toEqual(['d/a.js']);
    expect(adj.get('d/a.css')).toBeUndefined(); // the input map is not mutated
  });

  it('decides orphan eligibility from role, location and adapter hints', () => {
    expect(orphanEligible({ path: 'src/x.ts', role: 'source' }, 'src')).toBe(true);
    expect(orphanEligible({ path: 'src/x.test.ts', role: 'test' }, 'src')).toBe(false);
    expect(orphanEligible({ path: 'next.config.js', role: 'source' }, '.')).toBe(false);
    expect(orphanEligible({ path: 'scripts/build.js', role: 'source' }, 'src')).toBe(false); // outside srcDir
    expect(orphanEligible({ path: 'tools/importer/a.js', role: 'source' }, '.', [/^tools\/importer\//])).toBe(false);
    expect(orphanEligible({ path: 'scripts/form-validator.js', role: 'source' }, '.')).toBe(true);
  });
});

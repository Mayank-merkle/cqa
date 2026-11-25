// What the pipeline reviews, for every stack. The rule is: everything in the
// repository, except files that must never be read (environment and secret
// files) and files that are not authored text (dependencies, build output,
// lockfiles, binaries, minified or generated bundles, oversized data).
//
// Before this module the enumerator reviewed only JS/TS under an adapter's
// srcDir, so CSS, JSON, YAML, HTML, shell scripts and CI workflows (e.g.
// .github/workflows) were silently outside every review pass. Anything that is
// not in the exclusion list below is now in scope, and every exclusion is
// recorded with a reason in the manifest's coverage so nothing disappears
// unannounced.

export type FileKind =
  | 'code' // js/ts family: import-graph participants
  | 'style' // css, scss, sass, less
  | 'markup' // html and template languages
  | 'script' // shell, python, powershell, other non-graph code
  | 'config' // json, yaml, toml, xml, dotfiles, Dockerfile
  | 'ci' // GitHub Actions, GitLab, Azure, Jenkins, CircleCI pipelines
  | 'docs' // markdown, text docs
  | 'text'; // any other text (csv, patches, ...)

// 200 KB: above this a file is almost always data or generated output, and at
// ~4 chars/token it would cost more than a whole work unit for little signal.
export const MAX_FILE_BYTES = 200_000;

const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const STYLE_EXT = /\.(?:css|scss|sass|less|pcss|styl)$/i;
const MARKUP_EXT = /\.(?:html?|xhtml|vue|svelte|astro|ejs|hbs|handlebars|njk|pug|liquid)$/i;
const SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|rb|go|java|kt|rs|php|pl|lua)$/i;
const CONFIG_EXT = /\.(?:jsonc?|json5|ya?ml|toml|ini|cfg|conf|properties|xml|plist|env\.example)$/i;
const DOCS_EXT = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const CONFIG_NAMES = /^(?:dockerfile(?:\..+)?|makefile|gnumakefile|procfile|\.[\w.-]*(?:rc|ignore|config|attributes|editorconfig|nvmrc|npmignore|hlxignore|browserslistrc)|\.editorconfig|\.nvmrc)$/i;

// CI/CD definitions are classified before the generic config rule so they get
// pipeline-specific review (pinned actions, permissions, script injection).
const CI_PATH = /(?:^|\/)(?:\.github\/|\.circleci\/|\.gitlab-ci\.ya?ml$|\.gitlab\/|azure-pipelines[^/]*\.ya?ml$|bitbucket-pipelines\.ya?ml$|jenkinsfile[^/]*$|buildspec[^/]*\.ya?ml$|cloudbuild\.ya?ml$|\.drone\.ya?ml$|\.travis\.ya?ml$)/i;

export function classifyKind(rel: string): FileKind {
  const path = rel.replace(/\\/g, '/');
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (CI_PATH.test(path)) return 'ci';
  if (CODE_EXT.test(name)) return 'code';
  if (STYLE_EXT.test(name)) return 'style';
  if (MARKUP_EXT.test(name)) return 'markup';
  if (SCRIPT_EXT.test(name)) return 'script';
  if (CONFIG_EXT.test(name) || CONFIG_NAMES.test(name)) return 'config';
  if (DOCS_EXT.test(name)) return 'docs';
  return 'text';
}

// ---------------------------------------------------------------------------
// Files that must never be read, sent to a model, or quoted in a report.
// ---------------------------------------------------------------------------

const ENV_FILE = [
  /^\.env(?:\..+)?$/i, // .env, .env.local, .env.production, .env.example
  /\.env$/i, // prod.env
  /^env\.(?:example|sample|template|local|dev|development|prod|production|staging|qa|test)$/i,
];

const SECRET_FILE = [
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc|ovpn|der|tfstate|tfvars|secret|secrets)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:\.npmrc|\.yarnrc|\.pypirc|\.netrc|\.htpasswd|\.git-credentials|\.dockercfg|\.pgpass|\.s3cfg)$/i,
  // Data-file names only: `secrets.ts` or `credentials.js` are source code
  // (a helper that reads from a vault) and must stay reviewable.
  /^credentials?(?:\.(?:json|ya?ml|toml|ini|txt|csv|properties|conf|xml))?$/i,
  /^secrets?(?:\.(?:json|ya?ml|toml|ini|txt|csv|properties|conf|xml|env))?$/i,
  /(?:^|[._-])(?:service[-_]?account|serviceaccount)[\w.-]*\.json$/i,
  /[._-]credentials?\.json$/i,
  /^local\.settings\.json$/i, // Azure Functions local secrets
  /^terraform\.tfvars(?:\.json)?$/i,
];

const SECRET_DIR = /(?:^|\/)(?:\.aws|\.ssh|\.gnupg|\.kube|\.docker)\//i;

export function isEnvOrSecretFile(rel: string): boolean {
  const path = rel.replace(/\\/g, '/');
  const name = path.slice(path.lastIndexOf('/') + 1);
  return ENV_FILE.some((r) => r.test(name)) || SECRET_FILE.some((r) => r.test(name)) || SECRET_DIR.test(path);
}

// Name-based matching cannot catch a key pasted into an innocuously named
// file, so a sample of each included file is also checked for private key
// blocks. Such a file is excluded rather than sent for review.
export function hasPrivateKeyMaterial(sample: string): boolean {
  return /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(sample);
}

// ---------------------------------------------------------------------------
// Not authored text: reviewing these costs tokens and yields nothing.
// ---------------------------------------------------------------------------

// Directory names that are never authored source anywhere in a tree.
const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.nyc_output',
  '.idea',
  '.vscode',
  '.yarn',
  'dist',
  'build',
  'coverage',
  'cdk.out',
  '__pycache__',
  '.pytest_cache',
  '.terraform',
]);

// The pipeline's own output and agent worktrees, which live under .claude/
// next to real config (settings.json, hooks) that is reviewed.
const CLAUDE_OWN = /(?:^|\/)\.claude\/(?:cqa(?:[.-][^/]*)?|worktrees)\//i;

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Pipfile\.lock|poetry\.lock|Gemfile\.lock|Cargo\.lock|go\.sum)$/i;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tiff?|psd|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|wav|ogg|zip|gz|tgz|bz2|xz|rar|7z|pdf|docx?|xlsx?|pptx?|exe|dll|so|dylib|class|jar|wasm|bin|dat|sqlite3?|db|ttc|lockb)$/i;
const MINIFIED = /(?:\.min\.[cm]?(?:js|css)|\.map|\.bundle\.[cm]?js|\.chunk\.[cm]?js)$/i;
const LICENSE = /(?:^|\/)(?:licen[cs]e|notice|copying)(?:\.(?:md|txt|rst))?$/i;

// Reason a path should be skipped from its name/size alone, or null to keep it.
export function universalExclusion(rel: string, bytes: number): string | null {
  const path = rel.replace(/\\/g, '/');
  if (path.split('/').some((seg) => EXCLUDED_DIRS.has(seg))) return 'dependency, VCS or build output directory';
  if (CLAUDE_OWN.test(path + '/') || CLAUDE_OWN.test(path)) return 'CQA pipeline output / agent worktree';
  if (isEnvOrSecretFile(path)) return 'environment or secret file (never read)';
  if (LOCKFILE.test(path)) return 'lockfile (generated; dependencies are covered by npm audit)';
  if (BINARY_EXT.test(path)) return 'binary or media file';
  if (/\.svg$/i.test(path)) return 'vector image asset';
  if (MINIFIED.test(path)) return 'minified or generated bundle';
  if (LICENSE.test(path)) return 'license text';
  if (bytes > MAX_FILE_BYTES) return `larger than ${Math.round(MAX_FILE_BYTES / 1000)} KB (likely data or generated)`;
  return null;
}

// A NUL byte in the first chunk is the standard cheap test for a binary file
// whose extension did not give it away.
export function looksBinary(sample: Buffer): boolean {
  const n = Math.min(sample.length, 8000);
  for (let i = 0; i < n; i++) if (sample[i] === 0) return true;
  return false;
}

// Adapter skip patterns exist to keep the *old* source-only scope tidy. Under
// review-everything these reasons describe files that ARE authored and must be
// reviewed (tests, stories, mocks, tooling config, docs, tooling dirs), so the
// adapter skip is not applied for them. Every other adapter skip (dependency,
// build output, codegen, vendored libraries, nested workspaces, type
// declarations, static assets) still applies.
const REVIEWABLE_SKIP_REASONS = [
  /^test file$/,
  /^storybook story$/,
  /^test mock$/,
  /^mock api infra$/,
  /^tooling config/,
  /^tooling\/hidden directory/,
  /^non-runtime/,
  /^content-migration tooling/,
];

export function skipStillApplies(reason: string): boolean {
  return !REVIEWABLE_SKIP_REASONS.some((r) => r.test(reason));
}

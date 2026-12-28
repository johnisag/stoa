#!/usr/bin/env bash
# kb-survey.sh — stack-agnostic codebase scanner for kb-bootstrap.
# Produces a structured survey report on stdout. Designed to be consumed by
# LLM agents as the first phase of the KB bootstrap workflow.
#
# Usage:
#   kb-survey.sh [--root <dir>] [--json] [--max-files <n>]
#
# Modes:
#   default   — structured text survey (samples up to --max-files per category)
#   --json     — a short JSON summary (project facts, manifests, languages); the text output has every section
#   --max-files 0 — unlimited results per category
#
# Output sections:
#   meta, manifests, languages, entry-points, architecture, data-models,
#   api-surface, infra, tests, business-logic, tech-debt-signals
#
# Zero dependencies beyond bash 4+, git, and standard Unix tools (find, awk, grep).
set -uo pipefail

ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
MAX_FILES_PER_CAT=50
JSON_OUT=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) ROOT="$2"; shift 2 ;;
    --max-files) MAX_FILES_PER_CAT="$2"; shift 2 ;;
    --json) JSON_OUT=true; shift ;;
    --help|-h)
      echo "Usage: kb-survey.sh [--root <dir>] [--json] [--max-files <n>]"
      echo ""
      echo "Stack-agnostic codebase scanner. Outputs a structured survey report."
      echo "  --root <dir>       Project root to scan (default: git root or pwd)"
      echo "  --json             Short JSON summary (facts, manifests, languages)"
      echo "  --max-files <n>    Max files per category (default 50, use 0 for unlimited)"
      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

cd "$ROOT" || { echo "Cannot cd to $ROOT" >&2; exit 1; }

# ── Helpers ──────────────────────────────────────────────────────────────────

# List all tracked files (git if available, else find)
tracked_files() {
  if git rev-parse --git-dir >/dev/null 2>&1; then
    git ls-files --cached --others --exclude-standard 2>/dev/null \
      | while IFS= read -r f; do [ -f "$f" ] && echo "$f"; done
  else
    find . -type f \
      -not -path '*/.git/*' -not -path '*/node_modules/*' \
      -not -path '*/.venv/*' -not -path '*/__pycache__/*' \
      -not -path '*/dist/*' -not -path '*/build/*' \
      -not -path '*/target/*' -not -path '*/.next/*' \
      2>/dev/null | sed 's|^\./||'
  fi
}

# Count files by extension
lang_stats() {
  tracked_files | awk -F. '
    NF > 1 {
      ext = tolower($NF)
      gsub(/[^a-z0-9]/, "", ext)
      if (ext != "") counts[ext]++
    }
    NF == 1 { noext++ }
  END {
    for (e in counts) printf "%s\t%d\n", e, counts[e]
    if (noext) printf "no-ext\t%d\n", noext
  }' | sort -t$'\t' -k2 -rn
}

# Match files by name pattern (case-insensitive). Uses find for speed.
# MAX_FILES_PER_CAT=0 means unlimited.
match_globs() {
  local pattern="$1"
  local limit="$MAX_FILES_PER_CAT"
  [ "$limit" -eq 0 ] && limit=999999
  find . -type f \
    -not -path '*/.git/*' -not -path '*/node_modules/*' \
    -not -path '*/.venv/*' -not -path '*/__pycache__/*' \
    -not -path '*/dist/*' -not -path '*/build/*' \
    -not -path '*/target/*' -not -path '*/.next/*' \
    2>/dev/null \
    | sed 's|^\./||' \
    | grep -iE "$pattern" | head -n "$limit" || true
}

# Read file content (with line cap for performance).
# Not currently used by the survey sections, but available for future
# content-scanning phases.
read_file() {
  local f="$1"
  local max_lines=2000
  head -n "$max_lines" "$f" 2>/dev/null || true
}

# Extract signal: grep -r for patterns across code files, return matching lines.
# Uses include flags to target source files (much faster than per-file iteration).
SRC_INCLUDES=(
  --include='*.py' --include='*.js' --include='*.ts' --include='*.jsx' --include='*.tsx'
  --include='*.go' --include='*.rs' --include='*.java' --include='*.kt' --include='*.scala'
  --include='*.rb' --include='*.ex' --include='*.exs' --include='*.zig' --include='*.swift'
  --include='*.c' --include='*.cpp' --include='*.h' --include='*.hpp'
  --include='*.cs' --include='*.fs' --include='*.clj' --include='*.lua'
  --include='*.php' --include='*.dart' --include='*.mjs' --include='*.cjs'
  --include='*.vue' --include='*.svelte'
)
EXCLUDE_DIRS=(
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv
  --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build
  --exclude-dir=target --exclude-dir=.next --exclude-dir=vendor
  --exclude-dir=.cache --exclude-dir=coverage --exclude-dir=.nuxt
)
extract_signals() {
  local pattern="$1"
  local limit="${2:-20}"
  grep -rnE "$pattern" "${SRC_INCLUDES[@]}" "${EXCLUDE_DIRS[@]}" \
    . 2>/dev/null | head -n "$limit" || true
}

# ── Survey sections ──────────────────────────────────────────────────────────

survey_meta() {
  local total_files file_count repo_size
  total_files=$(tracked_files | wc -l | tr -d ' ')
  repo_size=$(du -sh "$ROOT" 2>/dev/null | cut -f1 || echo "unknown")
  local branch=""
  if git rev-parse --git-dir >/dev/null 2>&1; then
    branch=$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "detached")
  fi
  local last_commit=""
  if git rev-parse --git-dir >/dev/null 2>&1; then
    last_commit=$(git -C "$ROOT" log -1 --format="%h %s (%cr)" 2>/dev/null || echo "")
  fi
  echo "total_files: $total_files"
  echo "repo_size: $repo_size"
  echo "branch: $branch"
  echo "last_commit: $last_commit"
  echo "scan_mode: fast"
}

survey_manifests() {
  # Package manifests reveal the tech stack and dependencies
  local manifests=(
    "package.json" "go.mod" "Cargo.toml" "pyproject.toml" "setup.py"
    "requirements.txt" "Gemfile" "pom.xml" "build.gradle" "build.sbt"
    "composer.json" "mix.exs" "deno.json" "bun.lockb" "flake.nix"
    "CMakeLists.txt" "Makefile" "Dockerfile" "docker-compose.yml"
    "docker-compose.yaml" ".env.example" "turbo.json" "nx.json"
    "pnpm-workspace.yaml" "lerna.json" "rush.json"
  )
  for m in "${manifests[@]}"; do
    if [ -f "$m" ]; then
      echo "manifest: $m"
    fi
  done
  # Monorepo workspace globs
  if [ -f "pnpm-workspace.yaml" ]; then
    echo "workspace: $(grep -E '^\s+-' pnpm-workspace.yaml 2>/dev/null | tr -d ' -' | head -5)"
  fi
}

survey_languages() {
  echo "lang_stats:"
  lang_stats | head -20 | while IFS=$'\t' read -r ext count; do
    echo "  $ext: $count"
  done
}

survey_entry_points() {
  # Entry points: main files, index files, server starts, CLI bins
  local patterns=(
    'main\.(py|go|rs|java|c|cpp|js|ts|rb|ex|exs|zig)$'
    'index\.(js|ts)$'
    'server\.(js|ts|py|go|rs)$'
    'app\.(js|ts|py|go|rs|java)$'
    'cli\.(js|ts|py|go|rs)$'
    '^bin/'
  )
  echo "entry_points:"
  for p in "${patterns[@]}"; do
    match_globs "$p" | head -10 | while IFS= read -r f; do
      echo "  $f"
    done
  done
  # Common framework entry signatures
  echo "framework_entries:"
  local framework_patterns=(
    'if __name__.*__main__'
    'app\.listen\(|server\.listen\('
    'func main\(\)'
    'public static void main'
    'def handler\(|def lambda_handler'
    '@app\.route|@app\.get|@app\.post|@app\.put|@app\.delete'
    'router\.(get|post|put|delete|patch)\('
    'FastAPI\(|Flask\(|Express\(\)|createServer'
    '@Controller|@RestController|@RequestMapping'
    'Bootstrap\(|Server\.create\(|Start\('
  )
  for p in "${framework_patterns[@]}"; do
    local hit
    hit=$(extract_signals "$p" 5 || true)
    [ -n "$hit" ] && echo "  $hit" | head -3
  done
}

survey_architecture() {
  # Service/module boundaries: top-level dirs and their purpose
  echo "top_level_dirs:"
  find . -maxdepth 2 -type d \
    -not -path '*/.git/*' -not -path '*/node_modules/*' \
    -not -path '*/.venv/*' -not -path '*/__pycache__/*' \
    -not -path '*/dist/*' -not -path '*/build/*' \
    -not -path '*/target/*' -not -path '*/.next/*' \
    -not -path '*/vendor/*' -not -path '*/.cache/*' \
    2>/dev/null \
    | sed 's|^\./||' | sort | head -30 \
    | while IFS= read -r d; do
      [ -n "$d" ] && [ "$d" != "." ] && echo "  $d"
    done

  # Monorepo packages
  echo "packages:"
  for pkg_file in $(match_globs '(^|/)package\.json$' | head -20); do
    local name
    name=$(jq -r '.name // empty' "$pkg_file" 2>/dev/null || python3 -c "import json;print(json.load(open('$pkg_file')).get('name',''))" 2>/dev/null || echo "")
    [ -n "$name" ] && echo "  $name ($pkg_file)"
  done
  # Go modules
  for go_mod in $(match_globs '^go\.mod$' 2>/dev/null | head -5); do
    local mod
    mod=$(head -1 "$go_mod" 2>/dev/null | sed 's/^module //')
    [ -n "$mod" ] && echo "  $mod ($go_mod)"
  done
  # Rust crates
  for cargo in $(match_globs '(^|/)Cargo\.toml$' | head -10); do
    local name
    name=$(grep -m1 '^name' "$cargo" 2>/dev/null | sed 's/.*= *"\(.*\)"/\1/' || true)
    [ -n "$name" ] && echo "  $name ($cargo)"
  done
}

survey_data_models() {
  echo "data_model_files:"
  local dm_patterns=(
    '(^|/)(schema|model|entity|migration|type)s?/'
    '(^|/)(schema|model|entity|type)s?\.(sql|py|go|rs|ts|js|java|rb)$'
    '\.(sql|prisma|graphql|proto|thrift|avsc)$'
    '(prisma/schema\.prisma|drizzle/|knex/|sequelize/)'
  )
  for p in "${dm_patterns[@]}"; do
    match_globs "$p" | head -10 | while IFS= read -r f; do
      echo "  $f"
    done
  done
  # ORM/framework signals
  echo "orm_signals:"
  local orm_patterns=(
    'class.*Model|db\.Model|Base\.,|Entity|@Table|@Column'
    'prisma|drizzle|typeorm|sequelize|sqlalchemy|gorm|diesel'
    'CREATE TABLE|ALTER TABLE'
    'migration|migrate'
  )
  for p in "${orm_patterns[@]}"; do
    local hit
    hit=$(extract_signals "$p" 3 || true)
    [ -n "$hit" ] && echo "  $hit" | head -2
  done
}

survey_api_surface() {
  echo "route_definitions:"
  local route_patterns=(
    '@app\.(route|get|post|put|patch|delete)|@router\.(route|get|post|put|patch|delete)'
    'app\.(get|post|put|patch|delete)\(|router\.(get|post|put|patch|delete)\('
    '@(Get|Post|Put|Patch|Delete|Request)Mapping'
    'http\.HandleFunc|mux\.HandleFunc|r\.Methods\('
    '@(Get|Post|Put|Patch|Delete)\('
    'spec\.(Get|Post|Put|Delete)\(|Operation\('
    'GraphQL|gql|resolver|mutation|query'
    'addRoute|registerRoute|defineRoute'
  )
  for p in "${route_patterns[@]}"; do
    local hit
    hit=$(extract_signals "$p" 10 || true)
    [ -n "$hit" ] && echo "  $hit" | head -5
  done
  # OpenAPI/Swagger specs
  echo "api_specs:"
  for f in $(match_globs '(openapi|swagger)\.(json|yaml|yml)$' | head -5); do
    echo "  $f"
  done
  for f in $(match_globs '\.(proto|graphql|gql)$' | head -10); do
    echo "  $f"
  done
}

survey_infra() {
  echo "ci_cd:"
  for f in $(match_globs '^\.github/workflows/.*\.ya?ml$' | head -5); do echo "  $f"; done
  for f in $(match_globs '(^|/)(\.gitlab-ci\.yml|\.circleci/config\.yml|Jenkinsfile)$' | head -5); do echo "  $f"; done
  echo "containers:"
  for f in $(match_globs '(^|/)Dockerfile' | head -5); do echo "  $f"; done
  for f in $(match_globs '(^|/)docker-compose.*\.ya?ml$' | head -5); do echo "  $f"; done
  echo "iac:"
  for f in $(match_globs '(^|/)terraform/.*\.tf$' | head -10); do echo "  $f"; done
  for f in $(match_globs '(^|/)(pulumi|cdk|sam|serverless)\.(ts|js|py|yaml|json)$' | head -5); do echo "  $f"; done
  echo "config:"
  for f in $(match_globs '(^|/)\.env(\.example|\.*)?$' | head -5); do echo "  $f"; done
  for f in $(match_globs '(^|/)(config|settings)\.(json|yaml|yml|toml|ini|env)$' | head -5); do echo "  $f"; done
}

survey_tests() {
  echo "test_dirs:"
  find . -maxdepth 3 -type d \( -name "test*" -o -name "spec*" -o -name "__tests__" \) \
    2>/dev/null | sed 's|^\./||' | sort | head -10 \
    | while IFS= read -r d; do echo "  $d"; done
  echo "test_files:"
  local tf_count
  tf_count=$(match_globs '(test|spec)\.(js|ts|py|go|rs|java|rb)$' | wc -l | tr -d ' ')
  echo "  total: $tf_count"
  match_globs '(test|spec)\.(js|ts|py|go|rs|java|rb)$' | head -10 | while IFS= read -r f; do
    echo "  $f"
  done
  echo "test_frameworks:"
  local tf_patterns=(
    'pytest|unittest|nose'
    'jest|vitest|mocha|jasmine|cypress|playwright'
    'go test|testing\.T'
    '#\[test\]|#\[cfg\(test\)\]'
    'JUnit|TestNG|@Test'
    'RSpec|MiniTest'
  )
  for p in "${tf_patterns[@]}"; do
    local hit
    hit=$(extract_signals "$p" 2 || true)
    [ -n "$hit" ] && echo "  $hit" | head -1
  done
  echo "test_coverage:"
  for f in $(match_globs '(^|/)\.coveragerc$|^lcov\.info$|^coverage\.lcov$|^jacoco\.xml$' | head -3); do
    echo "  $f"
  done
}

survey_business_logic() {
  # Heuristic: files in core domain dirs with high cyclomatic complexity proxy
  echo "domain_dirs:"
  for d in src core lib app domain internal pkg services modules; do
    if [ -d "$d" ]; then
      local fc
      fc=$(find "$d" -type f -not -path '*/node_modules/*' -not -path '*/__pycache__/*' 2>/dev/null | wc -l | tr -d ' ')
      echo "  $d/ ($fc files)"
    fi
  done

  # High-signal code patterns: business rule indicators
  echo "business_rule_signals:"
  local br_patterns=(
    '(business|domain|policy|rule|validation|workflow)_?(logic|rule|policy|engine)'
    '(if|elif|else|when|switch|case|match).*(role|permission|admin|owner|tenant)'
  )
  for p in "${br_patterns[@]}"; do
    local hit
    hit=$(extract_signals "$p" 5 || true)
    [ -n "$hit" ] && echo "  $hit" | head -3
  done
}

survey_tech_debt() {
  echo "todo_fixme_count:"
  local count=0
  # Use grep -r instead of xargs to avoid arg-length issues on large repos.
  # Cap at 200 results for performance.
  count=$(grep -rilE 'TODO|FIXME|HACK|XXX|BUG' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv \
    --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build \
    --exclude-dir=target \
    . 2>/dev/null | head -200 | wc -l | tr -d ' ' || echo "0")
  echo "  files_with_tech_debt_markers: $count"

  echo "deprecated_signals:"
  local dep_count
  dep_count=$(grep -rilE '@deprecated|deprecated|legacy' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv \
    --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build \
    --exclude-dir=target \
    . 2>/dev/null | head -100 | wc -l | tr -d ' ' || echo "0")
  echo "  files_with_deprecation: $dep_count"

  echo "large_files:"
  # Files > 500 lines (potential refactor candidates) — scan tracked files only.
  # Sorted numerically by line count descending.
  tracked_files | head -500 | while IFS= read -r f; do
    [ -f "$f" ] || continue
    local lines
    lines=$(wc -l < "$f" 2>/dev/null || echo 0)
    if [ "$lines" -gt 500 ]; then
      printf "  %d lines: %s\n" "$lines" "$f"
    fi
  done | sort -rn | head -10
}

survey_cross_cutting() {
  echo "auth_patterns:"
  grep -rnE '(auth|jwt|session|oauth|token|password|login|rbac|permission)' \
    --include='*.py' --include='*.js' --include='*.ts' --include='*.go' --include='*.rs' \
    --include='*.java' --include='*.rb' --include='*.ex' --include='*.exs' \
    --include='*.zig' --include='*.swift' --include='*.kt' --include='*.scala' \
    --include='*.c' --include='*.cpp' --include='*.h' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv \
    --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build \
    --exclude-dir=target \
    . 2>/dev/null | head -10 || echo "  (none detected)"
  echo "error_handling:"
  grep -rnE '(try|catch|except|error|panic|recover|Result<|Either<|EitherT)' \
    --include='*.py' --include='*.js' --include='*.ts' --include='*.go' --include='*.rs' \
    --include='*.java' --include='*.rb' --include='*.ex' --include='*.exs' \
    --include='*.zig' --include='*.swift' --include='*.kt' --include='*.scala' \
    --include='*.c' --include='*.cpp' --include='*.h' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv \
    --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build \
    --exclude-dir=target \
    . 2>/dev/null | head -10 || echo "  (none detected)"
  echo "logging_patterns:"
  grep -rnE '(console\.(log|info|warn|error)|logging\.|logger\.|log\.|slog\.|tracing::|log4j|structlog|zap|sentry)' \
    --include='*.py' --include='*.js' --include='*.ts' --include='*.go' --include='*.rs' \
    --include='*.java' --include='*.rb' --include='*.ex' --include='*.exs' \
    --include='*.zig' --include='*.swift' --include='*.kt' --include='*.scala' \
    --include='*.c' --include='*.cpp' --include='*.h' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv \
    --exclude-dir=__pycache__ --exclude-dir=dist --exclude-dir=build \
    --exclude-dir=target \
    . 2>/dev/null | head -10 || echo "  (none detected)"
}

# ── JSON output helpers ──────────────────────────────────────────────────────

# JSON escape: backslash-escape backslash and double-quote.
json_escape() {
  sed 's/\\/\\\\/g; s/"/\\"/g'
}

# Emit a JSON object from "key: value" lines on stdin. Handles quoting and commas.
emit_kv_object() {
  local first=true
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local key="${line%%:*}"
    local val="${line#*: }"
    key=$(printf '%s' "$key" | json_escape)
    val=$(printf '%s' "$val" | json_escape)
    if [ "$first" = true ]; then
      printf '    "%s": "%s"' "$key" "$val"
      first=false
    else
      printf ',\n    "%s": "%s"' "$key" "$val"
    fi
  done
  echo ""
}

# Emit a JSON string array from lines on stdin.
emit_str_array() {
  local first=true
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    local val
    val=$(printf '%s' "$line" | json_escape)
    if [ "$first" = true ]; then
      printf '    "%s"' "$val"
      first=false
    else
      printf ',\n    "%s"' "$val"
    fi
  done
  echo ""
}

# ── Main ─────────────────────────────────────────────────────────────────────

if [ "$JSON_OUT" = true ]; then
  echo '{'
  echo '  "meta": {'
  survey_meta | emit_kv_object
  echo '  },'
  echo '  "manifests": ['
  survey_manifests | grep '^manifest:' | sed 's/^manifest: //' | emit_str_array
  echo '  ],'
  echo '  "languages": {'
  # survey_languages: "  ext: count" → numeric values, no trailing comma
  survey_languages | grep '^  ' | sed 's/^  //' | while IFS=: read -r key val; do
    [ -z "$key" ] && continue
    key=$(printf '%s' "$key" | json_escape)
    val=$(echo "$val" | tr -d ' ')
    printf '    "%s": %s,\n' "$key" "$val"
  done | sed '$ s/,$//'
  echo '  }'
  # For JSON mode, keep it concise — agents can run without --json for full detail
  echo '}'
else
  echo "══════════════════════════════════════════════════════════════════════════════"
  echo "KB CODEBASE SURVEY — $(basename "$ROOT")"
  echo "Generated: $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo "══════════════════════════════════════════════════════════════════════════════"
  echo ""
  echo "── META ──────────────────────────────────────────────────────────────────────"
  survey_meta
  echo ""
  echo "── MANIFESTS & PACKAGE FILES ─────────────────────────────────────────────────"
  survey_manifests
  echo ""
  echo "── LANGUAGES ─────────────────────────────────────────────────────────────────"
  survey_languages
  echo ""
  echo "── ENTRY POINTS ──────────────────────────────────────────────────────────────"
  survey_entry_points
  echo ""
  echo "── ARCHITECTURE (dirs, packages, modules) ────────────────────────────────────"
  survey_architecture
  echo ""
  echo "── DATA MODELS ───────────────────────────────────────────────────────────────"
  survey_data_models
  echo ""
  echo "── API SURFACE ───────────────────────────────────────────────────────────────"
  survey_api_surface
  echo ""
  echo "── INFRASTRUCTURE ────────────────────────────────────────────────────────────"
  survey_infra
  echo ""
  echo "── TESTS ─────────────────────────────────────────────────────────────────────"
  survey_tests
  echo ""
  echo "── BUSINESS LOGIC SIGNALS ────────────────────────────────────────────────────"
  survey_business_logic
  echo ""
  echo "── CROSS-CUTTING (auth, error handling, logging) ─────────────────────────────"
  survey_cross_cutting
  echo ""
  echo "── TECH DEBT SIGNALS ─────────────────────────────────────────────────────────"
  survey_tech_debt
  echo ""
  echo "══════════════════════════════════════════════════════════════════════════════"
  echo "END OF SURVEY"
  echo "══════════════════════════════════════════════════════════════════════════════"
fi

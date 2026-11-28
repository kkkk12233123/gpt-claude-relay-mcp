<#
.SYNOPSIS
  Install codex-relay (MCP server) and the codex-discuss / codex-delegate skills for Claude Code.

.DESCRIPTION
  1. Copies server/codex-relay.mjs to ~/.claude/codex-relay/ (a stable location, independent of this repo).
  2. Registers it as a user-scope MCP server named "codex-relay" (claude mcp add --scope user).
  3. Copies skills/codex-discuss and skills/codex-delegate to ~/.claude/skills/.
  Re-running the script updates everything in place. No API keys are used.

.EXAMPLE
  .\scripts\install.ps1
  .\scripts\install.ps1 -Uninstall
#>
param(
  [switch]$Uninstall,
  [switch]$SkipMcp,
  [switch]$SkipSkills
)

$ErrorActionPreference = 'Stop'
$RepoRoot   = Split-Path -Parent $PSScriptRoot
$ClaudeHome = Join-Path $env:USERPROFILE '.claude'
$InstallDir = Join-Path $ClaudeHome 'codex-relay'
$SkillsDir  = Join-Path $ClaudeHome 'skills'
$ServerName = 'codex-relay'
$SkillNames = @('codex-discuss', 'codex-delegate')

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2($msg) { Write-Host "    $msg" -ForegroundColor Yellow }

function Test-Cmd($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

# Windows PowerShell 5.1 turns native stderr into terminating errors under 'Stop',
# so run native commands with 'Continue' and collect stdout+stderr as plain text.
function Invoke-Native {
  param([string]$Exe, [string[]]$Arguments)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $Exe @Arguments 2>&1 | ForEach-Object { "$_" }
    return [pscustomobject]@{ Code = $LASTEXITCODE; Text = (($out | Out-String).Trim()) }
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Remove-McpRegistration {
  if (-not (Test-Cmd 'claude')) { return }
  $null = Invoke-Native 'claude' @('mcp', 'remove', $ServerName, '--scope', 'user')
}

if ($Uninstall) {
  Write-Step 'Removing MCP server registration'
  Remove-McpRegistration
  Write-Ok "removed '$ServerName' (user scope)"
  Write-Step 'Removing skills'
  foreach ($s in $SkillNames) {
    $p = Join-Path $SkillsDir $s
    if (Test-Path $p) { Remove-Item -Recurse -Force $p; Write-Ok "removed $p" }
  }
  if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir; Write-Ok "removed $InstallDir" }
  Write-Host ''
  Write-Host 'Uninstalled. Restart Claude Code to apply.' -ForegroundColor Green
  exit 0
}

# --- prerequisites -----------------------------------------------------------
Write-Step 'Checking prerequisites'
if (-not (Test-Cmd 'node')) { throw 'Node.js is not installed (https://nodejs.org/). Node 18+ is required.' }
Write-Ok ("node " + (Invoke-Native 'node' @('--version')).Text)

if (-not (Test-Cmd 'claude')) { throw 'Claude Code CLI (claude) was not found in PATH.' }
Write-Ok ("claude " + (Invoke-Native 'claude' @('--version')).Text)

if (Test-Cmd 'codex') {
  Write-Ok (Invoke-Native 'codex' @('--version')).Text
  $login = (Invoke-Native 'codex' @('login', 'status')).Text
  if ($login -match 'ChatGPT') {
    Write-Ok "$login (no API billing)"
  } elseif ($login -match 'API key') {
    Write-Warn2 "$login"
    Write-Warn2 'codex-relay refuses API-key logins. Run: codex logout ; codex login  (sign in with ChatGPT)'
  } else {
    Write-Warn2 "Codex is not logged in. Run: codex login  (sign in with your ChatGPT account)"
  }
} else {
  Write-Warn2 'Codex CLI not found. Install it with: npm install -g @openai/codex  then run: codex login'
}

# --- server ------------------------------------------------------------------
Write-Step "Installing server to $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Force (Join-Path $RepoRoot 'server\codex-relay.mjs') (Join-Path $InstallDir 'codex-relay.mjs')
Copy-Item -Force (Join-Path $RepoRoot 'package.json') (Join-Path $InstallDir 'package.json')
$ServerPath = Join-Path $InstallDir 'codex-relay.mjs'
Write-Ok $ServerPath

if (-not $SkipMcp) {
  Write-Step "Registering MCP server '$ServerName' (user scope)"
  Remove-McpRegistration
  $res = Invoke-Native 'claude' @('mcp', 'add', '--scope', 'user', $ServerName, '--', 'node', $ServerPath)
  if ($res.Code -ne 0) { throw "claude mcp add failed: $($res.Text)" }
  Write-Ok $res.Text
}

# --- skills ------------------------------------------------------------------
if (-not $SkipSkills) {
  Write-Step "Installing skills to $SkillsDir"
  New-Item -ItemType Directory -Force -Path $SkillsDir | Out-Null
  foreach ($s in $SkillNames) {
    $src = Join-Path $RepoRoot "skills\$s"
    $dst = Join-Path $SkillsDir $s
    if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
    Copy-Item -Recurse -Force $src $dst
    Write-Ok "/$s -> $dst"
  }
}

Write-Host ''
Write-Host 'Done. Restart Claude Code (or open a new session), then try:' -ForegroundColor Green
Write-Host '  /codex-discuss  <topic to discuss with Codex>'
Write-Host '  /codex-delegate <task for Codex to implement under Claude''s review>'
Write-Host 'Check the setup any time with: claude mcp get codex-relay'

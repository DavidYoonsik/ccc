# Flow Studio local agent, set up on Windows: finds a Node.js to run it with, fetches one for the
# agent alone when this computer has none, then hands everything it was given to the agent.
#
#   powershell -ExecutionPolicy Bypass -File flow_local_agent_setup.ps1 install --server https://flow-studio.example.com --token <personal token> [--folder <a folder>]
#   ... flow_local_agent_setup.ps1 --server ... --token ...      (this once, while the window is open)
#   ... flow_local_agent_setup.ps1 uninstall
#
# The Node.js it fetches is the official node.exe, checked against the checksum written below,
# and kept in the agent's own folder (%APPDATA%\FlowStudio\runtime). Nothing is installed for the
# rest of the computer, no administrator right is asked, and `uninstall` takes it away.
# A Node.js 18 or later already on this computer is used as it is and nothing is fetched.
# FLOW_LOCAL_AGENT_OWN_NODE=1 uses the agent's own even so; FLOW_NODE_DIST names another place
# that serves the same files (a mirror inside the company).
#
# The agent answers with Claude Code or Gemini CLI. On a computer that has neither, Claude Code
# is installed with Anthropic's own installer (https://claude.ai/install.ps1, for this person
# alone), and a Claude Code that is not signed in is signed in here, in the browser. `uninstall`
# leaves Claude Code where it is. FLOW_LOCAL_AGENT_NO_CLAUDE=1 leaves all of this out;
# FLOW_CLAUDE_INSTALL names another place that serves the installer.
#
# Kept in plain ASCII: Windows PowerShell reads a file without a byte-order mark in the
# computer's own code page.

$NodeVersion = "v26.13.1"
$NodeSums = @{
  "x64"   = "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb"
  "arm64" = "00edc356a01d7fe586beebe7519bb1acdff9dd62064ce4cf12ff1ed4a8d1810e"
}

function Test-FlowNode([string]$Path) {
  # 18 or later, and it runs.
  try {
    & $Path -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)" 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

function Find-FlowNode([string]$Own, [string]$Work, [switch]$Quiet) {
  # This computer's, else the agent's own, fetched if it is not there yet. "" when there is none.
  if (-not $env:FLOW_LOCAL_AGENT_OWN_NODE) {
    $found = Get-Command node -ErrorAction SilentlyContinue
    if ($found -and (Test-FlowNode $found.Source)) { return $found.Source }
  }
  if ((Test-Path $Own) -and (Test-FlowNode $Own)) { return $Own }
  if ($Quiet) { return "" }
  $machine = $env:PROCESSOR_ARCHITEW6432
  if (-not $machine) { $machine = $env:PROCESSOR_ARCHITECTURE }
  $arch = switch ($machine) { "AMD64" { "x64" } "ARM64" { "arm64" } default { "" } }
  if (-not $arch) { Write-Host "Flow Studio: no Node.js is offered for this processor ($machine)."; return "" }
  $dist = $env:FLOW_NODE_DIST
  if (-not $dist) { $dist = "https://nodejs.org/dist" }
  $part = Join-Path $Work "node.exe"
  Write-Host "Flow Studio: this computer has no Node.js. Fetching one for the local agent alone ($NodeVersion, about 95 MB)..."
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$dist/$NodeVersion/win-$arch/node.exe" -OutFile $part
  } catch {
    Write-Host "Flow Studio: could not fetch Node.js from $dist ($($_.Exception.Message))"
    return ""
  }
  $got = (Get-FileHash -Algorithm SHA256 -Path $part).Hash.ToLower()
  if ($got -ne $NodeSums[$arch]) {
    Remove-Item -Force $part
    Write-Host "Flow Studio: the Node.js fetched is not the official build (checksum mismatch). It was thrown away."
    return ""
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $Own) | Out-Null
  Move-Item -Force $part $Own
  if (-not (Test-FlowNode $Own)) {
    Remove-Item -Force $Own
    Write-Host "Flow Studio: the Node.js fetched does not run on this computer."
    return ""
  }
  Write-Host "Flow Studio: fetched $Own"
  return $Own
}

function Find-FlowClaude {
  # Where Claude Code is on this computer (as the agent looks for it). "" when it is not.
  if ($env:FLOW_CLAUDE_CLI -and (Test-Path $env:FLOW_CLAUDE_CLI)) { return $env:FLOW_CLAUDE_CLI }
  $found = Get-Command claude -ErrorAction SilentlyContinue
  if ($found) { return $found.Source }
  $usual = Join-Path $env:USERPROFILE ".local\bin\claude.exe"
  if (Test-Path $usual) { return $usual }
  return ""
}

function Initialize-FlowCli([string]$Work) {
  # The program that answers, made ready before the agent starts: a computer with neither
  # Claude Code nor Gemini CLI gets Claude Code (the Claude desktop app is not it), with
  # Anthropic's own installer, and a Claude Code that is not signed in is signed in here, in
  # the browser. Nothing of this stops the setup: what could not be done is said.
  if ($env:FLOW_LOCAL_AGENT_NO_CLAUDE) { return }
  $from = $env:FLOW_CLAUDE_INSTALL
  if (-not $from) { $from = "https://claude.ai/install.ps1" }
  $claude = Find-FlowClaude
  if (-not $claude) {
    if (Get-Command gemini -ErrorAction SilentlyContinue) { return }
    Write-Host "Flow Studio: this computer has no Claude Code (the claude program; the Claude desktop app is a different program). Installing it with Anthropic's installer: $from"
    try {
      $installer = Join-Path $Work "claude-install.ps1"
      Invoke-WebRequest -UseBasicParsing -Uri $from -OutFile $installer
      & powershell -NoProfile -ExecutionPolicy Bypass -File $installer
    } catch { Write-Host "Flow Studio: the installer did not run ($($_.Exception.Message))" }
    $claude = Find-FlowClaude
    if (-not $claude) {
      Write-Host "Flow Studio: Claude Code could not be installed. The local agent is installed all the same. Install it yourself later, in PowerShell:  irm $from | iex   (Claude Code on Windows also needs Git for Windows.)"
      return
    }
    Write-Host "Flow Studio: installed Claude Code: $claude"
  }
  $said = ""
  try { $said = (& $claude auth status 2>$null | Out-String) } catch { }
  if ($said -match '"loggedIn":\s*true') { return }
  if ($said -notmatch '"loggedIn":\s*false') {
    Write-Host "Flow Studio: could not tell whether Claude Code is signed in. If no answer comes, open claude once in a terminal and sign in."
    return
  }
  Write-Host "Flow Studio: signing in to Claude Code. When the browser opens, sign in with the Claude account that has the subscription."
  try { & $claude auth login } catch { }
  if ($LASTEXITCODE -ne 0) { Write-Host "Flow Studio: the sign-in was not finished. The local agent is installed all the same. Sign in later with:  `"$claude`" auth login" }
}

function Invoke-FlowLocalAgentSetup([string[]]$Given, [string]$Beside) {
  $ProgressPreference = "SilentlyContinue"
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
  $agentHome = $env:FLOW_LOCAL_AGENT_HOME
  if (-not $agentHome) { $agentHome = Join-Path $env:APPDATA "FlowStudio" }
  $own = Join-Path $agentHome "runtime\node.exe"
  $work = Join-Path ([IO.Path]::GetTempPath()) ("flow-local-agent-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  try {
    $what = "run"
    if ($Given.Count -gt 0 -and ($Given[0] -eq "install" -or $Given[0] -eq "uninstall")) { $what = $Given[0] }
    $server = ""
    for ($i = 0; $i -lt $Given.Count - 1; $i++) { if ($Given[$i] -eq "--server") { $server = $Given[$i + 1].TrimEnd("/") } }

    if ($what -eq "uninstall") {
      # Taken away with whatever runs it; the agent's own Node.js goes last, once it has stopped.
      $kept = Join-Path $agentHome "flow_local_agent.js"
      $node = Find-FlowNode -Own $own -Work $work -Quiet
      if ((Test-Path $kept) -and $node) { & $node $kept @Given }
      else { Write-Host "Flow Studio: no installed local agent was found in $agentHome" }
      Start-Sleep -Seconds 1
      Remove-Item -Recurse -Force (Join-Path $agentHome "runtime") -ErrorAction SilentlyContinue
      if ((Test-Path $agentHome) -and -not (Get-ChildItem -Force $agentHome)) { Remove-Item -Force $agentHome }
      return
    }

    $node = Find-FlowNode -Own $own -Work $work
    if (-not $node) {
      Write-Host "Flow Studio: Node.js was neither found nor fetched. Install Node.js 18 or later from https://nodejs.org and run this again."
      return
    }
    $agent = Join-Path $work "flow_local_agent.js"
    if ($Beside -and (Test-Path (Join-Path $Beside "flow_local_agent.js"))) {
      Copy-Item (Join-Path $Beside "flow_local_agent.js") $agent
    } elseif ($server) {
      try { Invoke-WebRequest -UseBasicParsing -Uri "$server/flow_local_agent.js" -OutFile $agent }
      catch { Write-Host "Flow Studio: could not fetch the local agent from $server ($($_.Exception.Message))"; return }
    } else {
      Write-Host "Flow Studio: --server <the Flow Studio address> is needed."
      return
    }
    Initialize-FlowCli -Work $work
    & $node $agent @Given
  } finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  }
}

Invoke-FlowLocalAgentSetup -Given @($args) -Beside $PSScriptRoot

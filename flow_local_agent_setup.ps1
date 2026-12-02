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
    & $node $agent @Given
  } finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  }
}

Invoke-FlowLocalAgentSetup -Given @($args) -Beside $PSScriptRoot

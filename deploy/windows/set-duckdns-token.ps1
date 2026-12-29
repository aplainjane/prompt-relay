# Run interactively on Windows. The token is sent to SSH on stdin, never as an argument.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Domain)

$ErrorActionPreference = 'Stop'
if ($Domain -notmatch '^[a-z0-9-]+\.duckdns\.org$') { throw 'Invalid DuckDNS domain' }
Set-Location -LiteralPath (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$target = node --env-file=.env -p "process.env.RELAY_SSH || process.env.RELAY_HOST"
$folder = node --env-file=.env -p "process.env.RELAY_DIR || 'prompt-relay'"
if ($target -notmatch '^[a-z0-9_@.][a-z0-9_@.-]*$' -or $folder -notmatch '^[a-z0-9_./-]+$') {
    throw 'Check SSH settings in .env'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Prompt Relay | DuckDNS'
$form.ClientSize = New-Object Drawing.Size(490,240)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = New-Object Drawing.Font('Segoe UI',10)
$label = New-Object Windows.Forms.Label
$label.SetBounds(20,14,450,98)
$label.Text = "DuckDNS token for $Domain" + [Environment]::NewLine +
    "Save via SSH to $target ($folder/private) for Let's Encrypt DNS verification and renewal. This token can manage all domains on your DuckDNS account."
$inputBox = New-Object Windows.Forms.TextBox
$inputBox.SetBounds(20,115,450,28)
$inputBox.UseSystemPasswordChar = $true
$inputBox.MaxLength = 128
$status = New-Object Windows.Forms.Label
$status.SetBounds(20,150,450,24)
$save = New-Object Windows.Forms.Button
$save.Text = 'Save via SSH'
$save.SetBounds(221,185,138,36)
$cancel = New-Object Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.SetBounds(365,185,105,36)
$cancel.DialogResult = 'Cancel'
$form.AcceptButton = $save
$form.CancelButton = $cancel
$form.Controls.AddRange(@($label,$inputBox,$status,$save,$cancel))
$form.Add_Shown({ $form.Activate(); $inputBox.Focus() })
$save.Add_Click({
    $token = $inputBox.Text.Trim()
    if ($token -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
        $status.Text = 'Check the token format on duckdns.org.'
        return
    }
    $save.Enabled = $false
    $status.Text = 'Saving...'
    $form.Refresh()
    try {
        $command = 'set -eu; umask 077; cd ' + $folder + '/private; tmp=$(mktemp .token.XXXXXXXX); tr -d "\r\n" > "$tmp"; test "$(wc -c < "$tmp")" -eq 36; mv -fT "$tmp" duckdns-token'
        $token | & "$env:SystemRoot\System32\OpenSSH\ssh.exe" -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 $target $command
        if ($LASTEXITCODE) { throw 'SSH failed' }
        $inputBox.Clear()
        $inputBox.Enabled = $false
        $status.Text = 'Saved on the server. You can close this window.'
        $cancel.Text = 'Close'
        $form.AcceptButton = $cancel
    } catch {
        $status.Text = 'Unable to save. Check your SSH connection.'
        $save.Enabled = $true
    } finally { $token = $null }
})
try { [void]$form.ShowDialog() } finally { $form.Dispose() }

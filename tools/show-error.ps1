# Shows a settings or preview start-up error to the user (the Node runner has no window).
param([Parameter(Mandatory = $true)][string]$Message)
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.MessageBox]::Show($Message, 'ChatGPT background settings') | Out-Null
exit 1

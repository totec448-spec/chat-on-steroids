param([string]$Root, [string]$Title)
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
$form=New-Object Windows.Window
$form.Title=$Title; $form.Width=440; $form.Height=300; $form.WindowStartupLocation='CenterScreen'
$panel=New-Object Windows.Controls.StackPanel
$form.Content=$panel
$boxes=@()
for($i=0;$i -lt 3;$i++){
  $box=New-Object Windows.Controls.TextBox
  [Windows.Automation.AutomationProperties]::SetName($box,"Field $($i+1)")
  $box.Height=30; [void]$panel.Children.Add($box); $boxes+= $box
}
$button=New-Object Windows.Controls.Button
$button.Content='Submit benchmark'; $button.Height=30; [void]$panel.Children.Add($button)
$label=New-Object Windows.Controls.TextBlock
$label.Text='Ready'; [void]$panel.Children.Add($label)
$timer=New-Object Windows.Threading.DispatcherTimer; $timer.Interval=[TimeSpan]::FromSeconds(3); $script:count=0
$button.Add_Click({
  $script:count++; $label.Text='Pending '+$script:count; $button.IsEnabled=$false
  $timer.Stop(); $timer.Start()
  Add-Content -Encoding UTF8 -LiteralPath (Join-Path $Root 'events.txt') -Value ('submit '+$script:count+' '+(($boxes | ForEach-Object {$_.Text}) -join '|'))
})
$timer.Add_Tick({
  $timer.Stop(); $label.Text='Completed '+$script:count; $button.IsEnabled=$true
  Add-Content -Encoding UTF8 -LiteralPath (Join-Path $Root 'events.txt') -Value ('complete '+$script:count)
})
[void]$form.ShowDialog()

Option Explicit

If WScript.Arguments.Count <> 1 Then WScript.Quit 2

Dim shell, files, powershell, worker, node, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
worker = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "run-product-photo-worker.ps1")
node = WScript.Arguments(0)
If Not files.FileExists(worker) Or Not files.FileExists(node) Then WScript.Quit 2

command = Quote(powershell) & " -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File " & _
    Quote(worker) & " -NodeExecutable " & Quote(node)
WScript.Quit shell.Run(command, 0, True)

Function Quote(value)
    Quote = Chr(34) & value & Chr(34)
End Function

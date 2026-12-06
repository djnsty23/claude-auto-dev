' run-hidden-wait.vbs - run one command with no console window, and return its exit code.
'
' Task Scheduler's last result is the exit code of this script. A launcher that does not wait
' reports 0 whatever its command did, so a Brain clock whose launch is refused every five minutes
' reads as a clean run. This one waits. The command needs its own time limit: ending the task
' ends this script, not the command.
'
' As a scheduled task action:
'   wscript.exe //B //Nologo "<this file>" <program> [args...]
' Point it at a path that outlives a release, such as a clone, not the versioned plugin cache.
'
' Exit: the command's own code, 127 when it cannot start, 2 with no command.

Option Explicit

Dim cmd, i, code
If WScript.Arguments.Count = 0 Then WScript.Quit 2

For i = 0 To WScript.Arguments.Count - 1
    If i > 0 Then cmd = cmd & " "
    cmd = cmd & """" & WScript.Arguments(i) & """"
Next

' 0 = hidden window, True = wait. An error here must be a code, never a dialog.
On Error Resume Next
code = CreateObject("WScript.Shell").Run(cmd, 0, True)
If Err.Number <> 0 Then WScript.Quit 127
WScript.Quit code

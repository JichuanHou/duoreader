tell application "Finder" to set appDir to POSIX path of (container of (path to me) as alias)
do shell script "cd " & quoted form of appDir & " && ./start-duoreader.sh >/dev/null 2>&1 &"

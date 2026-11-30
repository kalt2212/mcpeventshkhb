# VHS script that records assets/demo.gif (run: vhs assets/demo.tape)
Output assets/demo.gif
Set FontSize 16
Set Width 1000
Set Height 500
Type "homebridge-events-mcp doctor --http --env-file ~/.homebridge-events-mcp/server.env"
Enter
Sleep 3s
Type "homebridge-events-mcp --http --env-file ~/.homebridge-events-mcp/server.env"
Enter
Sleep 5s

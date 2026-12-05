@echo off
rem Deployed to %USERPROFILE%\.local\bin\cms.cmd by AC "npm run sync:environment".
rem [CRITICAL] ASCII only - cmd.exe reads this in the OEM codepage.
claude --model sonnet %*

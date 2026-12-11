@echo off
REM ---------------------------------------------------------------
REM  JARVIS phone alerts - one-time setup
REM  1. Saves JARVIS's private push key as a GitHub secret (encrypted -
REM     nobody can read it, not even on the public repo), then deletes
REM     the local copy.
REM  2. Saves your phone's ALERT CODE (from JARVIS Settings -> Phone
REM     alerts) so the cloud trader can reach your phone.
REM  Run it again any time to replace the phone (new phone, reinstall).
REM ---------------------------------------------------------------
cd /d "%~dp0"
where gh >nul 2>nul || ( echo GitHub CLI is not installed. & pause & exit /b 1 )

if exist ".env.push" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env.push") do if "%%A"=="VAPID_PRIVATE_KEY" set "VKEY=%%B"
)
if defined VKEY (
  echo Saving JARVIS's push key to GitHub...
  gh secret set VAPID_PRIVATE_KEY -R Hisakoa2/jarvis -b "%VKEY%" || goto :fail
  del /q ".env.push"
  echo   done - local copy deleted.
) else (
  echo Push key already saved to GitHub earlier.
)

echo.
echo On your phone: JARVIS - Settings - PHONE ALERTS - ENABLE ALERTS,
echo then send the alert code to this PC and paste it below.
echo (Right-click in this window to paste, then press Enter.)
echo.
set "CODE="
set /p "CODE=Alert code: "
if not defined CODE ( echo No code pasted. & pause & exit /b 1 )
gh secret set PUSH_SUBSCRIPTION -R Hisakoa2/jarvis -b "%CODE%" || goto :fail
echo.
echo Done! JARVIS will now ping your phone when a setup forms, when it
echo takes a trade, and when the trade closes. Restarting the cloud trader...
gh workflow run bot.yml -R Hisakoa2/jarvis
pause
exit /b 0
:fail
echo Something went wrong. Make sure GitHub CLI is signed in (run: gh auth login).
pause
exit /b 1

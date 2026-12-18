@echo off
echo Installing tools (first time only)...
call npm install
echo.
echo A browser window will open: log in to Cloudflare and click Allow.
call npx wrangler login
echo.
echo Deploying Manuqon...
call npx wrangler deploy
echo.
echo Done. Your site address is shown above (ends with workers.dev).
pause

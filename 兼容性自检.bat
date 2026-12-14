@echo off
rem After a ChatGPT update: checks that the animation still fits the app. Exit ChatGPT
rem first; the check starts it without the animation, inspects it and closes it again.
start "" "%~dp0extension\startup-host.exe" --compat-check

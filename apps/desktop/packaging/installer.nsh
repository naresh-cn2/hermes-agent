# Custom NSIS macros for the OPEN-VERSE Windows installer.
#
# Electron resolves the application directory in this order:
#
#   resources/app.asar  ->  resources/app  ->  resources/default_app.asar
#
# and the first entry that exists wins. OPEN-VERSE ships its application
# unpacked (asar is off), so the app lives in resources/app. Releases before
# 2.0.0 shipped an app.asar archive instead. On a machine where the old
# installer never wrote an uninstall registry entry electron-builder has
# nothing to uninstall during the upgrade, so that archive survives - and it
# then silently shadows the freshly installed resources/app folder.
#
# The visible result is a crash on launch: the stale archive still carries the
# old package.json with "type": "module", so the CommonJS main process dies
# with "require is not defined in ES module scope" before the window is ever
# created.
#
# customInstall runs after the new payload has been written, so the archive is
# only removed when this build really installed the unpacked resources/app
# folder. A build that ships the archive itself keeps it.

!macro customInstall
  # The unpacked payload of this build has to be there - otherwise this
  # installer did not write an app folder, and an archive that is still there
  # belongs to a build that ships one on purpose.
  IfFileExists "$INSTDIR\resources\app\package.json" 0 openVerseStaleArchiveDone

  ClearErrors
  IfFileExists "$INSTDIR\resources\app.asar" 0 openVerseStaleArchiveDone
  Delete "$INSTDIR\resources\app.asar"

  # The error flag has to be read right here. A later command that succeeds
  # would clear it again and hide the failure.
  IfErrors 0 openVerseStaleArchiveDone

  # The archive is still open, which means an older OPEN-VERSE is running.
  # Leaving it in place would boot the old main process, so say so instead of
  # failing silently.
  DetailPrint "OPEN-VERSE: could not remove the app.asar of the previous version."
  IfSilent openVerseStaleArchiveDone
  MessageBox MB_OK|MB_ICONEXCLAMATION "OPEN-VERSE could not remove the app.asar of the previously installed version because it is still in use. Close OPEN-VERSE and run this installer again."
  openVerseStaleArchiveDone:

  # An archive that was shipped together with unpacked files leaves this
  # directory behind as well. It is harmless on its own, but it is dead weight
  # from a version that is no longer installed.
  ClearErrors
  IfFileExists "$INSTDIR\resources\app.asar.unpacked" 0 openVerseStaleArchiveCleaned
  RMDir /r "$INSTDIR\resources\app.asar.unpacked"
  openVerseStaleArchiveCleaned:
!macroend

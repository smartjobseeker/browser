# Managed Chrome policy

Chrome reads every `*.json` under `/etc/opt/chrome/policies/managed` at
startup, for every profile, whether it runs as the image user or as root. The
Dockerfile copies `managed/sjs.json` there.

## Why

The dashboard's live view relays the viewer's keyboard and mouse to the
browser as they are. The per-command filter (`src/cdp-guard.ts`) and the
device rules (`src/device-rules.ts`) sit in front of what the *server* sends
over the tunnel; they do not sit in front of the browser's own controls: the
address bar, the menus, the keyboard shortcuts. Without a policy, a typed
`file:` address opens a file of the container on the screen the view relays,
and the save/print/download controls reach the container's disk. This is
pre-launch review item 3.15 (ops repo, `planning/PRE-LAUNCH-REVIEW.md`).

| Key | What it shuts |
|---|---|
| `URLBlocklist: ["file://*"]` | No `file:` address loads, however it is typed: `file:`, `view-source:file:`, a directory, or a bare path the address bar rewrites to `file:`. |
| `AllowFileSelectionDialogs: false` | `Ctrl+O` / `Ctrl+S` / print-to-file open no OS file dialog, so the keyboard cannot pick a file to read or a place to write one. |
| `DownloadRestrictions: 3` | The browser blocks all downloads, a second lock beside the device's own (`device-rules.ts`), for the keyboard's own path. |
| `ExtensionInstallBlocklist: ["*"]` | No extension installs from the keyboard. |

Tried on Chrome 149 and 158 in a throwaway container: with the policy every
`file:` form ends on the browser's "This page is blocked" page (typed, and
through the debugging port), `Ctrl+O`, `Ctrl+S` and print-to-file open no
dialog and write no file, a page download writes nothing, and web pages and
the debugging port the client drives work as before.

## What it does not shut

`chrome://` pages (version, settings) still load by typing, and the developer
tools still open from the keyboard (`Ctrl+Shift+I`). `DeveloperToolsAvailability`
is **not** set, and must not be: switching the developer tools off by policy
also refuses the debugging port the client drives the browser over (tried on
both versions). This policy says nothing about what those two can reach.

Keep this in step with `cloud/chrome/chrome-policies/managed/sjs.json` in the
ops repo (the cloud dev/preview browser relays a live view the same way).

# Managed Chrome policy

Chrome reads every `*.json` under `/etc/opt/chrome/policies/managed` at
startup, for every profile, whether it runs as the image user or as root. The
Dockerfile copies `managed/sjs.json` there.

## Why

The dashboard's live view relays the viewer's keyboard and mouse to the
browser as they are. The per-command filter (`src/cdp-guard.ts`) and the
device rules (`src/device-rules.ts`) sit in front of what the _server_ sends
over the tunnel; they do not sit in front of the browser's own controls: the
address bar, the menus, the keyboard shortcuts. Without a policy, a typed
`file:` address opens a file of the container on the screen the view relays,
and the save/print/download controls reach the container's disk. This is
pre-launch review item 3.15 (ops repo, `planning/PRE-LAUNCH-REVIEW.md`).

| Key                                                                                       | What it shuts                                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `URLBlocklist`: `"file://*"`                                                              | No `file:` address loads, however it is typed: `file:`, `view-source:file:`, a directory, or a bare path the address bar rewrites to `file:`.                      |
| `URLBlocklist`: `"127.0.0.1"`, `"localhost"`, `"[::1]"`, `"[::ffff:7f00:1]"`, `"0.0.0.0"` | No page loads from the container's own loopback addresses, on any port. That is where the browser's debugging port answers; see below.                             |
| `URLBlocklist`: `"devtools://*"`, `"chrome://*"`                                          | No developer tools and none of the browser's own pages (settings, flags, `chrome://inspect`), by keyboard, menu or address; see below.                             |
| `NewTabPageLocation: "about:blank"`                                                       | A new tab is one of the browser's own pages, so it opens an empty one instead of "This page is blocked".                                                           |
| `EnableMediaRouter: false`                                                                | No casting: the browser looks for screens in the house by itself, past the proxy.                                                                                  |
| `MaxConnectionsPerProxy: 99`                                                              | Everything goes out through one proxy (below), and 32 connections, the default, is few for a page with many hosts.                                                 |
| `AllowFileSelectionDialogs: false`                                                        | `Ctrl+O` / `Ctrl+S` / print-to-file open no OS file dialog, so the keyboard cannot pick a file to read or a place to write one.                                    |
| `PrintingEnabled: false`                                                                  | `Ctrl+Shift+P` opens the system's print dialog, which the key above does not cover: "Print to File" listed every profile directory on the device and wrote a file. |
| `DownloadRestrictions: 3`                                                                 | The browser blocks all downloads, a second lock beside the device's own (`device-rules.ts`), for the keyboard's own path.                                          |
| `ExtensionInstallBlocklist: ["*"]`                                                        | No extension installs from the keyboard.                                                                                                                           |
| `PasswordManagerEnabled: false`                                                           | No saved passwords: Chrome fills one into a login page by itself. See below.                                                                                       |
| `PasswordLeakDetectionEnabled: false`                                                     | No question to Google after a sign-in whether the password has leaked. See below.                                                                                  |

Tried on Chrome 149 and 158 in a throwaway container: with the policy every
`file:` form ends on the browser's "This page is blocked" page (typed, and
through the debugging port), `Ctrl+O`, `Ctrl+S` and print-to-file open no
dialog and write no file, a page download writes nothing, and web pages and
the debugging port the client drives work as before.

## The debugging port's own pages

The browser's debugging server answers plain HTTP on its port, so its pages
(`http://127.0.0.1:<port>/json/version`) are web addresses like any other:
the command filter lets the server open them, and a web page can send the
browser there. Chrome 158 accepts a debugging connection from a page that was
loaded from that very address (Chrome 149 refused it). A script in such a page
could then send the browser any command, past the filter and the device rules.

The loopback entries close it: no document can be loaded from those hosts.
Tried on Chrome 158 with the entries in place: the address typed out, written
as a number or with a trailing dot (`2130706433`, `127.1`, `0x7f.1`,
`127.0.0.1.`), reached by a redirect, set by a script, or put in a frame
inside a web page all end on the blocked page; a request for it never reaches
the protocol's request interception, so the server cannot answer it with a
page of its own either; and no page gets a connection to the port. The client
is not a page (it connects from Node), so it drives the browser as before.

The origin Chrome accepts is exactly `http://127.0.0.1:<its own port>`, as far
as trying showed: pages on `localhost`, `[::1]`, `0.0.0.0`, the IPv4-mapped
form, other `127.x.y.z` addresses, the container's own address and the port
of a TCP forward were all refused, loaded or made up, also after the
browser's "access other apps and services on this device" prompt was allowed.
The other entries are there so the debugging server's status pages do not
load under another name. `127.x.y.z` addresses cannot be listed (the policy
takes no ranges) and are not needed today. This rests on Chrome's rule staying
what it is: after a Chrome bump, open `http://127.0.0.1:<port>/json/version`
in the image's browser and expect the blocked page, and try a page on another
loopback name against the port.

Nothing in an import needs a loopback page. If you serve something of your own
on the container's loopback and want this browser to open it, it will not.

## The home network, which this policy leaves to a proxy

The container sits in your home network, and whoever steers the live view can
type any address. On a device you share that is not only you, so no page may
reach your router or the other machines in the house. `URLBlocklist` cannot say
that: it knows single addresses, not ranges, and it judges a name without
looking up where it leads.

So `home-proxy.ts` runs in the container, on its loopback, and Chrome is started
with it as its only way out (`chrome-common.sh`, "The home network"). It looks a
name up once, refuses it when any of its addresses is private, loopback,
link-local or in a range of the container's own network interfaces, and connects
to the very address it checked. While it is not running nothing loads. It is a
SOCKS5 proxy, so a site gets the browser's own bytes, as without one. With
`SJS_PROXY_URL` set it is left out: every request then goes to that proxy, which may lead
into the house, so the client does not report `keepsApart` (below).

Before it there was a proxy script (PAC), which only told Chrome whether to
connect. Chrome looked the name up again, so a domain could answer with a public
address first and one in the house next, and a script that did not load let
everything through.

Tried with the image's own Chrome and a web server beside it: by number, by name,
as `::ffff:`, as a picture, a WebSocket, a `fetch`, over WebRTC (TURN over TCP and
UDP, STUN), over WebTransport, and with a domain that answered with a public
address and the server's in turn. The server saw none of it, and public sites
loaded.

A router may show its own page on your public address too, when it is asked from
inside. The container can't know that address, so the server says where the device
connects from (`seenFrom` in `authOk`), the client writes it down
(`src/browser/home-address.ts`) and the proxy refuses it: that IPv4 address, or the
/56 around an IPv6 one.

What is left: a device that only ever reaches the server over IPv6 does not learn
its IPv4 address, and one that reaches a server in the same house learns neither.
A router whose own IPv6 address is outside the device's /56 is not covered.
A container on Docker's own network does not see the house's public IPv6 range;
Docker gives it no IPv6 by default.

## The other accounts' profiles

Every account that uses the device has a profile directory with its sign-ins, and
Chrome opens one at a time, always as the same user. With the developer tools open
a page could be handed any file that user can read, another account's cookies
included: tried on Chrome 159, from the keyboard alone. `devtools://*` above
closes that way, and `chrome-common.sh` closes the files themselves: before each
launch every other profile is made root's, with no access for anyone else
(`lock_other_profiles`). `DeveloperToolsAvailability` is **not** set, and must not
be: switching the developer tools off by that policy also refuses the debugging
port the client drives the browser over (tried on Chrome 149 and 158).

After a Chrome bump, press `Ctrl+Shift+I` in the image's browser and expect
"DevTools not allowed on this page".

Where the profiles can't be closed (Chrome runs as root, or a network volume does
not let owners change) the start log says so, and the client does not tell the
server that it `keepsApart`: the server then lets only the device's owner open the
browser.

## Passwords

After a sign-in Chrome asks Google whether the password is known from a data
leak. When it is, Chrome puts a box over the page that takes the keyboard: until
someone closes it in the live view, everything that is typed goes nowhere, and a
program that drives the page is not told. The launcher's preferences already keep
Chrome from offering to save passwords, until someone switches that on; the policy
locks it.

Keep this in step with `cloud/chrome/chrome-policies/managed/sjs.json` in the
ops repo (the cloud dev/preview browser relays a live view the same way).

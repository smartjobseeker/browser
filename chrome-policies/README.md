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

| Key                                                                                       | What it shuts                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `URLBlocklist`: `"file://*"`                                                              | No `file:` address loads, however it is typed: `file:`, `view-source:file:`, a directory, or a bare path the address bar rewrites to `file:`. |
| `URLBlocklist`: `"127.0.0.1"`, `"localhost"`, `"[::1]"`, `"[::ffff:7f00:1]"`, `"0.0.0.0"` | No page loads from the container's own loopback addresses, on any port. That is where the browser's debugging port answers; see below.        |
| `AllowFileSelectionDialogs: false`                                                        | `Ctrl+O` / `Ctrl+S` / print-to-file open no OS file dialog, so the keyboard cannot pick a file to read or a place to write one.               |
| `DownloadRestrictions: 3`                                                                 | The browser blocks all downloads, a second lock beside the device's own (`device-rules.ts`), for the keyboard's own path.                     |
| `ExtensionInstallBlocklist: ["*"]`                                                        | No extension installs from the keyboard.                                                                                                      |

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

## The home network, which this policy leaves to Chrome's proxy script

The container sits in your home network, and whoever steers the live view can
type any address. On a device you share that is not only you, so no page may
reach your router or the other machines in the house. `URLBlocklist` cannot say
that: it knows single addresses, not ranges, and it judges a name without
looking up where it leads.

So `chrome-common.sh` (`home_network_pac`) gives Chrome a proxy script, which it
asks about every request, pictures and scripts in a page included. An address in
a private, loopback or link-local range, or a name that leads to one, is sent to
a port nothing listens on, and the page says there is no internet. Everything
else goes out directly, as it did before. With `SJS_PROXY_URL` set the script is
left out: every request then goes to that proxy and none into the house.

Tried with the image's own Chrome and a web server beside it, by number, by
name, as `::ffff:` and over IPv6, and as pictures in a public page: the server
saw all of them without the script and none with it. One trap: a rule for
`::ffff:0:0/96` matches every IPv4 address there is, public ones too.

Two things the script cannot do by itself. Chrome never asks it about `127.x.y.z`
and `169.254.x.y`, so `--host-resolver-rules` takes those away. And with IPv6 the
machines in a house have public addresses: at start the ranges of the container's
own interfaces are added. A container on Docker's own network does not see the
house's IPv6 range, and Docker gives it no IPv6 by default.

What is left: the script looks a name up, and Chrome looks it up again for the
request. Someone who runs a domain of their own can have it answer with a public
address first and one in your house next. And a router may show its own page on
your public address, which the container has no way of knowing. If you share with people you would not
let on your Wi-Fi, block the container from your network in your firewall as
well.

## What it does not shut

`chrome://` pages (version, settings) still load by typing, and the developer
tools still open from the keyboard (`Ctrl+Shift+I`). `DeveloperToolsAvailability`
is **not** set, and must not be: switching the developer tools off by policy
also refuses the debugging port the client drives the browser over (tried on
both versions). This policy says nothing about what those two can reach.

Keep this in step with `cloud/chrome/chrome-policies/managed/sjs.json` in the
ops repo (the cloud dev/preview browser relays a live view the same way).

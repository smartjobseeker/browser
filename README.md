# sjs-browser

The **sjs-browser** Docker image — the [Smart Job Seeker](https://smartjobseeker.com)
browser client that runs on a NAS or home server and connects to SJS over a
long-lived WebSocket channel. It drives a real Chrome instance with your home
IP, so job imports run on your own device instead of a shared cloud pool. The
desktop equivalent is [sjs-desktop](https://github.com/smartjobseeker/desktop).

This repository contains the **full source** of that client, plus the workflow
that builds and signs every release. It is the code your NAS actually runs —
you can read it, diff it between versions, and verify that the published image
and tarball were built from it.

## Trust model

Smart Job Seeker's design keeps the **client on your device open** and the
**import logic on the server proprietary**:

- **This client is open source.** Everything that runs on your hardware —
  Chrome launch flags, the CDP bridge, the tunnel connection, the VNC relay —
  lives in `src/` and is auditable here.
- **Releases are signed.** Each release ships a `*.tar.gz` bundle and a
  minisign signature (`*.tar.gz.minisig`). The in-container bootstrap verifies
  the signature against the public key baked into the image
  (`/sjs-browser/release.pub`, also published below) before running any update.
- **The server is proprietary.** Match scoring, run orchestration, and the
  logic that drives the browser live server-side and are not part of this
  repo.

## Sharing a device

You can share your device with other people from the SJS dashboard. What that
gives them:

- **One person at a time.** The server gives the live view to one person, or to
  the import that is running, and turns the others away.
- **Their own Chrome profile.** Each account has its own, with its own sign-ins.
  Chrome restarts on that person's profile before they see the screen, and on an
  empty one after a shared device's turn is over. The clipboard is emptied with
  each switch.
- **Not each other's files.** While one person's profile is open, the others are
  closed to the browser.
- **Not your home network.** Pages in this browser can't open your router or
  other machines in the house (`chrome-policies/README.md`).

The last two are in the image, which doesn't update itself. Until you pull a new
one, only you can open the browser on your device; the imports of people you
share it with do run. The same goes for a device with `SJS_PROXY_URL`: where your
own proxy leads isn't known here.

A VNC client of your own on your network (`SJS_VNC_PASSWORD`) shows the screen
whoever's turn it is, so leave it off on a device you share.

They do use your internet connection and your IP address, so share it with
people you trust.

## What's here

| Path | What it is |
|---|---|
| `src/` | The TypeScript client (run via `tsx` in the container) |
| `Dockerfile` | Builds the image: Chrome + Xvfb + VNC + the client |
| `bootstrap.sh` | On-start auto-update: fetch → verify signature → run latest |
| `enrol.sh` | Picks the device key: `SJS_API_TOKEN`, the kept `/data/device-key`, or a one-time `SJS_ENROL_TOKEN` traded for one |
| `entrypoint.sh`, `chrome-common.sh` | Container startup + Chrome supervisor |
| `home-proxy.ts` | The way out for pages: to the internet, not into your home network |
| `scripts/chrome-pin.sh` | Checks and bumps the pinned Chrome version |
| `chrome-policies/` | Managed Chrome policy baked into the image: no `file:` addresses, developer tools, file dialogs or downloads from the browser's own controls |
| `release.pub` | minisign public key for verifying release tarballs |
| `docker-compose.example.yml` | Starting point for your own deployment |

## Running it

Install instructions, the current Docker Compose template, and the
`ghcr.io/smartjobseeker/sjs-browser` image tag live in the SJS dashboard under
**Devices → Add device**. A minimal starting point is in
`docker-compose.example.yml` — copy it, set `SJS_SERVER_URL` and
`SJS_API_TOKEN` (from the dashboard), and start the container.

An agent connected to SJS over MCP can do this for you: its `set_up_browser`
tool gives it the command with a one-time `SJS_ENROL_TOKEN` instead of a key.
On the first start `enrol.sh` trades that token for the device's own key and
keeps it in `/data/device-key`, so the volume must persist.

The image auto-updates: on each container start the bootstrap fetches the
latest signed release from this repo, verifies it, and runs it — so you stay
current without editing your compose file. `SJS_BROWSER_AUTO_UPDATE=false` turns
that off, and `SJS_BROWSER_CHANNEL` says which releases to follow (`stable` by
default, `beta`, or one tag like `v1.0.0`).

## Keeping it up to date

sjs-browser self-updates in two layers, and you mostly only think about the
first:

- **App code** (the client in `src/`) auto-updates on every container start
  and once every six hours while running. No setup, no second container.
- **Image** (Chrome, Node, base OS) only changes when you pull a new Docker
  image — manually, or via your platform's image-update flow.

### How the app-code auto-update works

On startup the in-container bootstrap fetches the
[latest signed release](https://github.com/smartjobseeker/browser/releases/latest),
verifies its minisign signature against the public key baked into the image,
extracts it under `/data/app/<version>/`, and atomically swaps
`/data/app/current` to point at it. The runtime exec's from that directory.

Once running, a watchdog re-checks every six hours. When a new release is
found it exits `0`; with `restart: unless-stopped` Docker recreates the
container and the bootstrap picks up the new tarball.

If the bootstrap can't reach GitHub, fails the signature check, or hits any
other error, it falls back to the previously-installed code or to the source
baked into the image — the container is always runnable, including fully
offline on first boot.

To turn it off:

```yaml
environment:
  SJS_BROWSER_AUTO_UPDATE: "false" # no calls to GitHub; run the code on disk only
```

The container then runs the version it fetched last, or the code in its image if
it never fetched one. This needs an image newer than v1.0.7-beta.7. On an older
one, set `SJS_BROWSER_CHANNEL: "disabled"`, which still works on newer ones too.

To run one version, for example to test a beta while a newer one is out, name it
twice: the image tag sets Chrome and the base OS, the channel sets the app code.
With only the image tag, the container still follows the stable releases.

```yaml
image: ghcr.io/smartjobseeker/sjs-browser:v1.0.7-beta.9
environment:
  SJS_BROWSER_CHANNEL: "v1.0.7-beta.9"
```

### Updating the image (Chrome, Node, base OS)

The app code auto-updates, but the image does not. Pull a new image when you
want Chrome, Node, or the base OS updated:

```bash
docker compose pull
docker compose up -d
```

Chrome's security fixes reach you only this way: a new Chrome means a new
image, never an app-code auto-update. Each image pins the stable Chrome of its
day, so pull when a new image is out (your platform's auto-update does it for
you), and at least every month or two.

The image was called `gitaarik036/sjs-browser`, on Docker Hub, until 2026-12-30.
If your settings still say so, change it to
`ghcr.io/smartjobseeker/sjs-browser` with the same tag. It is the same image and
your sign-ins stay, as long as `/data` is on a volume. The old name still gets
new images for now, but will stop.

If your platform has a built-in image-update flow, use it:

- **Synology** (Container Manager): enable **Auto-update** on the project.
- **TrueNAS Scale 24.10+**: the app shows an **Update** button when a new
  image is out. It pulls the image and starts the app again.
- **Unraid**: install the **CA Auto Update Applications** plugin and enable it
  for the sjs-browser container.
- **QNAP** (Container Station): no built-in scheduler — pull manually, or cron
  `docker compose pull && up -d`.
- **Plain Docker**: a cron entry, e.g.
  `0 4 * * 0 cd /opt/sjs-browser && docker compose pull && docker compose up -d`,
  or the Watchtower overlay in `docker-compose.watchtower.yml`. The overlay needs
  the Docker socket, which is full control of Docker on that machine.

**TrueNAS Scale ≤ 24.04** (Bluefin / Cobia / Dragonfish) runs apps on
k3s + containerd, not Docker. The bootstrap still works, but image updates are
awkward: if the app updates yet the startup version line doesn't change,
containerd is serving a stale cached image. Force a fresh pull from the system
shell:

```bash
sudo k3s crictl pull ghcr.io/smartjobseeker/sjs-browser:latest
# or evict the cached image and let the redeploy pull it:
sudo k3s crictl rmi  ghcr.io/smartjobseeker/sjs-browser:latest
sudo k3s crictl images | grep sjs-browser   # list cached versions
```

### Chrome inside the container

Chrome runs as an ordinary user of the image (`sjs`, id 10001), not as root.
On the first start of this image the profiles under `/data/sessions` are
handed to that user; your sign-ins stay. If a profile's owner cannot be
changed at all (a read-only or network volume, a container without the CHOWN
capability), Chrome runs as root for that profile, as older images did, and
the log says so. Once a profile is the user's, root no longer writes into it
and Chrome is never started as root on it again. `SJS_CHROME_ROOT=1` runs
Chrome as root on purpose; without it again, the profile is handed back to
the user at the next start.

Chrome's own sandbox, which keeps a page's process away from the rest of the
browser, needs namespaces that a container may not create by default. At
start the container asks Chrome whether its sandbox works here and logs
`[Chrome] Sandbox: on` or `off`. To switch it on, let the container create
namespaces:

```yaml
cap_add:
  - SYS_ADMIN
```

or run it with a seccomp profile that permits user namespaces. Without either
the image works as before, with the sandbox off. `SJS_CHROME_SANDBOX=off`
keeps it off even where it would work.

### Where the browser says it is

A job site's bot check compares what the browser reports about itself with
the connection it comes from. A browser that reports what a server does, on a
home address, stands out, so this one reports what a browser in your home
would:

- **WebGL**, drawn on the CPU (SwiftShader) as on a computer without a usable
  graphics card. Pages are still put together without it, so it costs CPU
  only while a page draws with WebGL, as some bot checks do for a moment.
- **Your time zone**, from `TZ` (default UTC), as in `TZ: "Europe/Amsterdam"`.
- **Your languages**, for the pages' `navigator.languages` and the
  `Accept-Language` header, from `SJS_BROWSER_LANGUAGES` in the order you
  prefer them, as in `SJS_BROWSER_LANGUAGES: "nl-NL,nl,en-US,en"` (default:
  Chrome's own, `en-US`). It is set in the profiles you already have too.

The device key is the runtime's alone: Chrome is started without
`SJS_API_TOKEN`, `SJS_ENROL_TOKEN` and `SJS_VNC_PASSWORD` in its
environment, so a page that got out of Chrome would not find them there.

### Which version is running, and rolling back

The container logs its app-code version on startup:

```
============================================
 Smart Job Seeker — sjs-browser
   Build: 1.0.0 (2026-06-06T17:23:35Z)
   Server: wss://...
============================================
```

`Build` is the *runtime* version (whatever the bootstrap last extracted),
which can differ from the image tag if the bootstrap has upgraded the app
beyond what shipped baked into the image. Run `docker inspect` on the
container to see the image tag itself.

If an update breaks something, pin the channel to the last known good release
and restart — the bootstrap fetches it (or uses the disk cache) and stays
there until you set the channel back to `stable`. Release tags are immutable,
so any prior tarball is always fetchable; all versions are listed at
<https://github.com/smartjobseeker/browser/releases>.

## Verifying a release

Each tarball is signed with the project's minisign key. The matching public
key ships in the image at `/sjs-browser/release.pub` and is published here for
offline verification.

**Public key** (`untrusted comment: minisign public key FF5126A6C6B6C206`):

```
RWQGwrbGpiZR/1LYFGtHDhBoFMwRUGITN8r4Gv1wRhoFO22tBL2mNRKQ
```

To verify a tarball you've downloaded:

```bash
minisign -Vm sjs-browser-vX.Y.Z.tar.gz \
  -P RWQGwrbGpiZR/1LYFGtHDhBoFMwRUGITN8r4Gv1wRhoFO22tBL2mNRKQ
```

## Building from source

```bash
docker build -t sjs-browser .
```

The build context is this repository root. Type-check the client with
`npm install && npx tsc --noEmit`.

The Dockerfile pins Chrome to one version and its checksum.
`scripts/chrome-pin.sh check` says whether Google's stable release has moved
past it (a weekly workflow runs that), and `scripts/chrome-pin.sh update`
rewrites the pin.

## License

See [LICENSE](LICENSE).

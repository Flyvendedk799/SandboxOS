# Braiwser on Ubuntu 24.04

These units are specific to SandboxOS service 3020 on the production host.
The gateway starts a pipe client. Each client connection starts a separate
Chromium service with a dynamic UID, a private profile and temporary directory,
one CPU of quota, 1 GiB memory, no swap and a 256-task limit. The service
receives only the debugging protocol. It chooses its own executable and flags.
The socket accepts up to eight connections from the gateway account.

Chromium's renderer sandbox needs user namespaces. The AppArmor exception
applies to the root-owned browser executable. Keep its entire path and
libraries outside directories writable by the gateway. The service hides
application data, source trees and runtime sockets. Private network destinations
are filtered independently of the gateway policy. DNS uses the host stub at
127.0.0.53. This deployment uses network-isolated hardened Cells without
localhost port previews. Do not use this network configuration on deployments
that require direct connections to Cell ports.

## Installation and updates

Use the Chrome for Testing Linux x64 build matching the pinned Playwright
runtime (currently 156.0.8078.4). Update the root-owned build when the runtime
changes or security fixes become available. From this directory as administrator
on the production host, with the official archive extracted in a clean directory
and CHROME_DIR pointing at its chrome-linux64 directory, run

```sh
set -eu
apt-get install --no-install-recommends libnspr4 libnss3 libatk1.0-0t64 \
  libatk-bridge2.0-0t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libasound2t64 libatspi2.0-0t64 fonts-liberation libcups2t64 libcairo2 libpango-1.0-0
install -d -m755 /opt/braiwser
cp -r "$CHROME_DIR" /opt/braiwser/chrome-linux64.new
chown -R root:root /opt/braiwser/chrome-linux64.new
chmod -R a+rX,go-w /opt/braiwser/chrome-linux64.new
chmod 755 /opt/braiwser/chrome-linux64.new/{chrome,chrome_crashpad_handler}
# For upgrades, drain sessions and move the previous directory aside first.
mv -T /opt/braiwser/chrome-linux64.new /opt/braiwser/chrome-linux64
install -m755 client launch /opt/braiwser/
install -m644 braiwser-chrome /etc/apparmor.d/
apparmor_parser -r /etc/apparmor.d/braiwser-chrome
install -m644 braiwser.socket braiwser@.service /etc/systemd/system/
install -Dm644 30-braiwser.conf /etc/systemd/system/serverhoster-app-3020.service.d/30-braiwser.conf
systemctl daemon-reload
systemctl enable --now braiwser.socket
systemctl restart serverhoster-app-3020
```

Open two browser windows and check `systemctl status 'braiwser@*.service'`.
Confirm different UIDs with `ps -C chrome -o uid,pid,comm`. Check the renderer
entries in /proc/PID/status for nested NSpid values and Seccomp mode 2.
Verify both windows can load a public page and that closing them stops their
units. For launch errors inspect `journalctl -u 'braiwser@*'`. Keep the gateway
override in place if a worker fails so launches stop until the worker is fixed.

## Startup and input latency

On this socket deployment the gateway prepares one blank browser within the
configured session limit and checks every ten seconds for room to replace it.
Each prepared process is assigned only once, with the window's viewport and
request policy installed before navigation. A used process is never offered to
another window. This costs one idle Chromium process when capacity is available.
Set `SANDBOXOS_BRAIWSER_WARM=0` to disable preparation.

Interactive navigation returns when the new document commits. Browser input
can proceed while images load. Agent navigation still waits for the full page.

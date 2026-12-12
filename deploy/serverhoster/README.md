# SandboxOS production releases

ServerHoster builds service 3020 from `master`. The control service runs the
installed launcher as `serverhoster`. It copies a successful checkout and its
installed dependencies into a new release, excluding Git metadata, environment
files and npm credentials. The app service mounts the selected release read-only
over its original working directory. Files seen from the host at
`/srv/serverhoster/apps/3020` outside that mount are the recovery copy.

The launcher verifies the running commit at `http://127.0.0.1:3020/health`.
A failed health check switches back to the prior release and marks the deployment
failed. On success it keeps the current and previous releases. Application data
lives separately in `/var/lib/shapp3020`. The browser and Cell services keep
their existing configuration.

## Verify a deployment

Compare `git rev-parse --short=12 origin/master` after fetching with
`build.commit` at `https://internettidene.dk/health`. Inspect the two links
under `/var/lib/serverhoster/sandboxos-releases` and the ServerHoster deployment
log if they differ. Run `python3 deploy/serverhoster/test_releases.py` for
offline tests of the switch and rollback.

## Provisioning the recovered VM

The supervisor and systemd configuration are administrator-installed files.
Updating app code never replaces them. These instructions assume the existing
3020 unit, its Polkit permissions, the service account, and a successful build
of the current master checkout. Run from this directory on the VM.

```sh
sudo install -d -o serverhoster -g serverhoster -m700 /var/lib/serverhoster/sandboxos-releases
sudo install -o root -g root -m755 serverhoster-supervise-sandboxos /usr/local/bin/
# First installation only, before enabling the mount
sudo -u serverhoster /usr/local/bin/serverhoster-supervise-sandboxos --bootstrap
sudo install -Dm644 40-release.conf /etc/systemd/system/serverhoster-app-3020.service.d/40-release.conf
sudo systemctl daemon-reload
```

Set the SandboxOS command in ServerHoster to
`exec /usr/local/bin/serverhoster-supervise-sandboxos`, enable automatic pulls
for `master`, and restart just SandboxOS. To restore the original recovery
copy, revert the command to `exec /usr/local/bin/serverhoster-supervise 3020`,
remove only the 40-release.conf drop-in, reload systemd and restart SandboxOS.

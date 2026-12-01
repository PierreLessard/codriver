# Running Co-Driver on a Linux server

systemd units for the bot, the web leaderboard and nightly backups, and a Caddy example for HTTPS.
They expect the code in `/opt/codriver`, the database in `/var/lib/codriver`, and a `codriver` user.

```sh
sudo useradd --system --home-dir /var/lib/codriver --create-home --shell /usr/sbin/nologin codriver
sudo git clone https://github.com/PierreLessard/codriver.git /opt/codriver
cd /opt/codriver && sudo npm ci && sudo npm run build
sudo ln -s "$(command -v node)" /usr/local/bin/codriver-node

# Configuration, readable by root only
sudo install -d -m 700 /etc/codriver
sudo install -m 600 deploy/env.example /etc/codriver/env
sudoedit /etc/codriver/env

# Start the bot first: it creates the database
sudo cp deploy/*.service deploy/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now codriver-bot codriver-backup.timer
sudo systemctl enable --now codriver-web    # optional
```

Node must be installed system-wide: the services can't use one in a home directory that the
`codriver` user can't read.

For HTTPS, adapt [`Caddyfile.example`](Caddyfile.example). Logs: `sudo journalctl -u codriver-bot`.

**Updating:** `cd /opt/codriver && sudo git pull && sudo npm ci && sudo npm run build`, then
`sudo systemctl restart codriver-bot codriver-web`.

**Restoring a backup:** stop both services, replace `/var/lib/codriver/codriver.db` with a file from
`/var/lib/codriver/backups` (owned by `codriver`), delete any `codriver.db-wal` and
`codriver.db-shm`, and start the services again.

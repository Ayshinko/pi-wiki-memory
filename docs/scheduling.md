# Schedule examples

## cron (Linux / macOS)

    crontab -e
    0 20 * * * cd "$HOME/wiki" && node _scripts/update-wiki.mjs >> "$HOME/wiki/_scripts/logs/cron.log" 2>&1

Note: cron's PATH often lacks node. Use `which node` for the absolute path:

    0 20 * * * cd "$HOME/wiki" && /usr/local/bin/node _scripts/update-wiki.mjs >> "$HOME/wiki/_scripts/logs/cron.log" 2>&1

## systemd user timer (Linux)

~/.config/systemd/user/wiki-nightly.service

    [Unit]
    Description=Fold recent conversations into the wiki

    [Service]
    Type=oneshot
    WorkingDirectory=%h/wiki
    ExecStart=/usr/bin/env node _scripts/update-wiki.mjs

~/.config/systemd/user/wiki-nightly.timer

    [Timer]
    OnCalendar=*-*-* 20:00:00
    Persistent=true

    [Install]
    WantedBy=timers.target

    systemctl --user daemon-reload
    systemctl --user enable --now wiki-nightly.timer

`Persistent=true` matters: it runs the job after a laptop wakes up late, instead
of skipping the day. The job remembers its own last-run timestamp in
`_scripts/last-run.txt`, so a missed night is still read in one pass.

## Windows

    powershell -NoProfile -ExecutionPolicy Bypass -File _scripts/register-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File _scripts/register-task.ps1 -Remove

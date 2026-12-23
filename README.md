# pi-extensions

Extensions for [Pi](https://pi.dev). Each one lives in its own folder with its own instructions.

| Folder | What it does |
| --- | --- |
| [gitlab](gitlab/README.md) | Reviews MRs, saves draft comments and runs pipelines in GitLab through glab; asks before every write |
| [youtrack](youtrack/README.md) | Finds and reads YouTrack tickets, creates a ticket after the user approves it |

## Install

```bash
pi install ~/Workdir/pi-extensions
```

Pi loads the extensions straight from this folder, so after a change run `/reload` or restart Pi. `pi config` turns single extensions on and off, `pi remove ~/Workdir/pi-extensions` removes them all.

To add an extension, create a folder and list its file in `pi.extensions` in `package.json`.

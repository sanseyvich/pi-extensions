# YouTrack for Pi, version 1.1

The model can find and read tickets. It can also create a ticket, but only after you see the full text and approve it. It cannot edit, comment on or delete anything.

The extension stays out of the way until you type `/youtrack`. The command turns on **YouTrack mode** for the current session: the model keeps only the `youtrack_*` tools and loses `bash`, `read`, `write` and the rest. The mode lasts until you start a new session with `/new`, because text from a ticket stays in the history and must not reach `bash`.

## Setup

Written for YouTrack Server 2024.3 and Pi 1.11.0 on macOS.

1. Install the extensions from the root of this repository, if you have not done it yet:

   ```bash
   pi install ~/Workdir/pi-extensions
   ```

2. Create a token in YouTrack: **Profile → Account Security → New token**. Choose only the **YouTrack** scope, not **YouTrack Administration**.

   This token can do everything your account can do in YouTrack, and it does not expire. If your admin can give you a separate account that only reads the projects you need and creates tickets there, use a token of that account. It is the strongest protection available.

3. Save the token in macOS Keychain. The command asks for the token twice and does not show it:

   ```bash
   security add-generic-password -U -s pi-youtrack -a youtrack.example.com -T "" -w
   ```

   Replace `youtrack.example.com` with your server name, including the port if the address has one.

4. Copy the settings template and fill it in:

   ```bash
   cp ~/Workdir/pi-extensions/youtrack/config.example.json ~/.pi/agent/youtrack.json
   ```

   - `url`: the YouTrack address, `https` only. If YouTrack lives under a path, include it: `https://example.com/youtrack`;
   - `projects`: allowed project IDs, the part before the dash in `APP-123`;
   - `allowedProviders`: the provider name of your local model from `~/.pi/agent/models.json`. While this list is empty, YouTrack mode does not turn on;
   - `defaults`: field values for new tickets, by project, for example `{"APP": {"System": "Graphite", "Type": "Task"}}`. Optional. Remove the example if your project has no such field.

5. Start Pi as usual, also from Herdr. If it is already running, use `/reload`.

macOS asks for access to the token when you first turn on YouTrack mode after starting Pi. Press **Allow**. **Always Allow** would let any program that runs `security`, `bash` in an ordinary Pi session included, read the token without asking.

## Usage

- `/youtrack` turns on YouTrack mode.
- `/youtrack APP-123` turns on the same mode and summarizes the ticket. A link to the ticket works too.
- Ordinary questions in YouTrack mode: "Which open tickets are assigned to me?", "What was decided in APP-123?".
- "Create a ticket about …": the model writes the text, you see it, type `yes` and press Enter to create the ticket. Enter alone does not create it: Pi asks again. Esc or any other text cancels. Every ticket is asked about separately.
- Fields such as Type or Priority: name them in your request, or keep the usual values in `defaults`. A value from the request wins over a default. When a required field has no value, the model gets the list of allowed values and asks you. You see all fields before you approve. Write people as logins, dates as `2026-01-31`, and several values with commas.

GitLab mode and YouTrack mode do not mix in one session. Run `/new` between them.

## Troubleshooting

| Message | What to do |
| --- | --- |
| `YouTrack is not set up` | Create or fix `~/.pi/agent/youtrack.json`; the end of the message says what is wrong |
| `model provider … is not in allowedProviders` | Add the name from the message to `youtrack.json`, if that model is internal |
| `this is a virtual model` | Select the local model itself in `/model`. A virtual model can pass tickets to another provider |
| `No access to the YouTrack token in Keychain` | Repeat step 3. The account name must match the server name in `url` |
| `YouTrack rejected the token (401)` | Save the token again. If a new one does not help, check that Keychain did not cut it: `security` accepts 128 characters at most when it asks for a password, so give the token a short name |
| `YouTrack answered 400: … is required` | A rule in the project needs that field. Name its value in your request or add it to `defaults` |
| `cannot read the field settings` | The token's account cannot see the project settings. Fields used in the last 10 tickets still work; for others, ask your YouTrack admin |
| `Project … has no field` | Check the field name in `defaults` or in your request. It must be written as in YouTrack |
| `No answer from YouTrack: … certificate` | Update Node.js to 22.15 or later, so that Pi can see the certificates trusted by macOS |

## How to check it yourself

- `youtrack.ts` contacts YouTrack in one place, the `request` function. `"POST"` is passed to it once, in `createTicket`, right after the approval.
- A search for `pi.exec` should find one call: reading the token from Keychain.
- The `tool_call` handler blocks every tool except the three `youtrack_*` ones in YouTrack mode.

## Limits

- YouTrack has no read-only or per-project tokens. The project list and the approval are enforced by this extension, not by the server.
- A ticket can contain text that misleads the model. Read the whole text before you approve a new ticket. Lines that start with `│` are ticket text; a long ticket is shown page by page.
- Attachments are listed by name only. Long descriptions and comments are cut, and only the latest 20 comments are read.
- Pi saves the session to disk as usual, ticket text included. When you resume it, YouTrack mode comes back, even with a broken `youtrack.json`, but only while this extension is installed. To keep nothing on disk, start `pi --no-session`.
- `/bug` in Pi can send the conversation to the Pi developers. Do not use it in a YouTrack session.
- Your other extensions, skills and `AGENTS.md` files still load in YouTrack mode. Other extensions run their own code, which this one cannot restrict.
- The extension runs with the permissions of your macOS user. It is not a sandbox.

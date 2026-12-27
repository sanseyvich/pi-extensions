# GitLab for Pi, version 1.6.1

The model can read MRs, diffs and pipelines. Two things are written to GitLab, and only after you see the full text and type `yes`:

- **Draft comments** from `/review`. You pick them one by one. Only you see them until you publish them in GitLab.
- **Pipeline runs.** The extension asks before every run and never remembers the answer.

The extension stays out of the way until you type `/gitlab`, `/review` or `/pipeline`. Each of them turns on **GitLab mode** for the current session: the model keeps only the `gitlab_*` tools and loses `bash`, `read`, `write` and the rest. The mode lasts until you start a new session with `/new`, because text from an MR stays in the history and must not reach `bash`.

## Setup

1. Update glab and Pi (tested with glab 1.141.0 and Pi 1.11.0):

   ```bash
   brew upgrade glab
   pi --version
   ```

2. Install the extension from the root of this repository:

   ```bash
   pi install ~/Workdir/pi-extensions
   ```

3. Create a token in GitLab: **Edit profile → Access → Personal access tokens → Generate token → Fine-grained token**.
   - Access: only the projects you need.
   - Permissions: **Project: Read**, **Merge Request: Read**, **Pipeline: Read**, **Job: Read**.
   - On the **User** tab, add **User: Read**. Without it, `glab auth login` in the next step fails with `insufficient_granular_scope`.
   - To save drafts and run MR pipelines, add **Merge Request: Update**.
   - If your project runs branch pipelines instead of MR pipelines, also add **Pipeline: Create**.
   - Expiration: 30–90 days.

4. Sign in to glab and paste the token when asked:

   ```bash
   glab auth login --hostname gitlab.example.com
   ```

   If glab already has a broader token for this server, the new one replaces it.

5. Copy the settings template and fill it in:

   ```bash
   cp ~/Workdir/pi-extensions/gitlab/config.example.json ~/.pi/agent/gitlab.json
   ```

   - `host`: the GitLab address without `https://`;
   - `projects`: allowed projects, for example `["team/app"]`;
   - `allowedProviders`: the provider name of your local model from `~/.pi/agent/models.json`. While this list is empty, GitLab mode does not turn on.

6. Start Pi as usual, also from Herdr. If it is already running, use `/reload`.

## Usage

- `/gitlab` turns on GitLab mode.
- `/review 123` turns on the same mode and reviews MR 123. With several projects, use `/review team/app 123`.
  After the report, choose what to do with each finding: save it as a draft, edit it first, or skip it. Then read the whole list, type the word `yes` and press Enter to save it. Enter alone only repeats the question, Esc refuses. Publish the drafts in GitLab, on the **Changes** tab of the MR.
  While the review runs, you see the file, the time and how much text the model has written so far: `thinking` is its reasoning, `answering` is the review itself. Esc stops it and shows what is ready.
- `/pipeline 123` asks for permission and runs a pipeline for MR 123. You can also ask the model to do it, and the same dialog appears.
- Ordinary questions in GitLab mode: "Which MRs are open?", "Why did the pipeline fail in MR 123?".

The review rules are in `checklist` in `~/.pi/agent/gitlab.json`. The more specific they are to your project, the better a weaker model does. If the model runs out of context, lower `maxDiffChars`. `maxFiles` limits the number of files in one review. `timeoutSeconds` (900 if not set) is the longest wait for one answer from the model. The model may think before it answers. If that takes too long, `"thinking": false` asks it not to: faster, but it can miss more. `language` sets the language of the findings. Run `/reload` after a change.

## Troubleshooting

| Message | What to do |
| --- | --- |
| `GitLab is not set up` | Create or fix `~/.pi/agent/gitlab.json`; the end of the message says what is wrong |
| `model provider … is not in allowedProviders` | Add the name from the message to `gitlab.json`, if that model is internal |
| `a virtual model can pass it on` | Select the internal model itself, not a virtual model that routes requests |
| `GitLab rejected the token (401)` | Run `glab auth login` again |
| `The token lacks a permission (403)` | Add the permission named in the message |
| `the model did not finish in … s` | With 0 characters written, check that the model answers in an ordinary Pi session. Otherwise raise `timeoutSeconds`, lower `maxDiffChars` or set `"thinking": false` |
| `its answer was cut off` | The model hit the output or context limit of the server, or repeated itself. Lower `maxDiffChars`, set `"thinking": false`, or raise the limit on the server |
| `Not found (404)` | Check the MR number and that the token can access the project |

## How to check it yourself

- `gitlab.ts` contacts GitLab in one place, the `glab` function. Reading goes through `gitlabGet`, which always sends `GET`.
- Writing goes through `gitlabPost`, which knows three addresses: create a draft, run an MR pipeline, run a branch pipeline. It is called twice, in `saveDrafts` and `runPipeline`, each time after `agree` has shown the full text and got a typed `yes`.
- `~/.pi/agent/gitlab-actions.log` gets a line for everything written to GitLab.
- The `tool_call` handler blocks every tool except the `gitlab_*` ones in GitLab mode.
- A search for `pi.exec` should find one call. There should be no `fetch(` or `http` outside comments and error text.
- If you only need reviews on screen, use a token without the write permissions. It protects you even if the code has a bug.

## Limits

- **Merge Request: Update** allows more than this extension does: editing an MR, rebasing it and publishing drafts. GitLab has no narrower permission for drafts. The extension never does these things, but the token could.
- A pipeline runs every job your CI starts automatically, deployments included. MRs from forks are refused, because their code could reach your CI secrets.
- `@name`, `#12` and lines such as `/merge` in a draft are put in backticks, so that publishing it does not notify people or run commands.
- An MR can contain text that misleads the model, so it may miss a problem. Do not merge on the basis of this review alone.
- The model does not assess removed lines in files that only remove code, or deleted files. The report lists them, and you need to review them yourself.
- Pi saves the session to disk as usual, MR code included. When you resume it, GitLab mode and the provider check come back, but only while this extension is installed. To keep nothing on disk, start `pi --no-session`.
- Your other extensions, skills and `AGENTS.md` files still load in GitLab mode. Other extensions run their own code, which this one cannot restrict.
- Job logs can contain secrets that GitLab did not mask. The local model will see them.
- The extension runs with the permissions of your macOS user. It is not a sandbox.
- Outside GitLab mode, a Pi session with `bash` can call glab with this token, write permissions included and without these dialogs, so keep the token narrow.
- A weaker model misses bugs. Its review adds to a human review and does not replace it.

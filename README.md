# MeatReviewer

Review Claude Code's changes in your browser, the way you review a GitHub pull request. You read the diff of the working tree and comment on lines. Claude gets your comments in its session right away, fixes the code and answers in the threads.

Everything stays on your machine: the server listens on `127.0.0.1` only, and its state lives in `.git/meatreview/`, so it never ends up in a commit.

## Installation

You need Node 18+ and git; there are no other dependencies. Install with one command:

```sh
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh                      # full
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh -s -- --skill-only   # skill only, nothing goes into bin
curl -fsSL https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh | sh -s -- --uninstall    # remove
```

The script downloads the latest version and copies the program into the skill directory, `~/.claude/skills/meatreview`. The easiest way to update is `meatreview update`, or ask Claude to "update meatreview": the new version is installed in the same mode. You can also rerun the install command, but with the same flag, or the mode changes. From a clone, `./install.sh` does the same and takes the same flags.

| | Full | Skill only |
|---|---|---|
| Browser review, comments and Claude's replies | yes | yes |
| `meatreview` command in `~/.local/bin` (must be on `PATH`) | yes | no |
| Claude session in the browser (`meatreview claude`, needs `python3`) | yes | no |

In full mode, `~/.local/bin/meatreview` is a link to the installed copy. To switch modes, run the script again with the other flag.

## Usage

In Claude Code, in any git repository, say "open review" or run `/meatreview`. A browser tab opens with the diff.

- Click "+" next to a line (Shift+click selects a range) and write a comment.
- **Send now** sends the comment immediately. **Add to batch** holds it back, and **Send batch** sends the whole batch.
- Claude's replies appear in the threads. Only you resolve conversations; Claude can only suggest resolving one.

With the full install, start Claude with `meatreview claude` (or `meatreview claude --continue`) instead of `claude`. The page then shows a panel at the bottom with Claude's console, and you can type into it.

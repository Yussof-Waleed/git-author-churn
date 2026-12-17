# git-author-churn

Author churn for any git repository: insertions, deletions, test share, and concentration, from `git log --numstat`.

```bash
bunx git-author-churn --last 90d --format html --out churn.html
```

Requires [Bun](https://bun.sh) and git. Run it inside the repository. It uses that checkout's root and `.mailmap`.

Churn is insertions plus deletions in the window, including lines later rewritten. It is not lines that still exist, and it is not `git blame`.

## Commands

```bash
bunx git-author-churn
bunx git-author-churn --since 2026-04-01 --until 2026-12-17
bunx git-author-churn --me someone@example.com --format json
```

`--format json` prints the full report to stdout. `--format html` writes a sortable report.

```bash
bunx git-author-churn --last 90d --digest
bunx git-author-churn --note --base main
bunx git-author-churn --baseline previous.json --protected src/core
bunx git-author-churn --repos ../checkouts
bunx git-author-churn --github-org your-org --repos ../checkouts
```

`--digest` prints the compare, the five hottest paths, and ownership changes. `--slack-webhook` posts that text. `--email-to` sends it with sendmail. `--repos` combines git checkouts in a directory. `--github-org` uses clones already on disk and lists the rest as not cloned. It does not clone.

Put squads in `git-author-churn.teams.json` as `{ "Platform": ["a@example.com"] }`. Bots and generated paths can live in `git-author-churn.json` under `bots` and `generated`. Known bots and generated paths are their own slice. Human concentration excludes bot authors.

```bash
bun https://raw.githubusercontent.com/Yussof-Waleed/git-author-churn/main/author-churn-report.ts --last 90d
```

## Report

- Commits, authors, insertions, deletions, net, and the test share of churn
- Concentration: top author, top 3, and how many authors cover 50% and 80%
- Slices: all files, without tests, tests only, and bots plus generated paths
- The previous period, when the window has a start
- Hot files and hot modules, labeled thrash, growth, or shrink
- Teams, when `git-author-churn.teams.json` or CODEOWNERS emails are present
- Directories, extensions, and months
- `--me` adds that author's rank and the split between application code and tests

HTML columns sort. Author tables also filter by name, email, minimum churn share, and the highlighted author.

## Options

```
--since <YYYY-MM-DD>   Author-date start, inclusive (default: first commit)
--until <YYYY-MM-DD>   Author-date end, inclusive (default: now)
--last <n|Nd|Nm|Ny>    Window ending now. Examples: 90, 30d, 6m, 1y
--me <email>           Highlight this author. Off unless you pass it
--code                 Only common source extensions
--all-files            Include lockfiles and build output
--customfiles [list]   Exclude endings, or open a menu when the list is omitted
--format <kind>        txt, md, html, or json (default: txt)
--out <path>           Write the report to a file
--json                 Shortcut for --format json
--help                 Show this help
--baseline <file>      Exit 1 when concentration or ownership breaks against this JSON report
--protected <path>     Fail the baseline when this path is a single owner. Repeatable
--note                 Print a pull request note for the current branch
--base <ref>           Base ref for --note
--pr <number>          Post the note with gh
--repos <dir>          Combine every git checkout directly inside this directory
--github-org <name>    Combine cloned repos from this GitHub org. Does not clone
--digest               Short compare, five hottest paths, and ownership changes
--slack-webhook <url>  Post the digest to Slack
--email-to <address>   Send the digest with sendmail
```

The default file set is text files, with lockfiles and build output excluded. `--code` keeps common source extensions. `--all-files` includes lockfiles and build output. `--customfiles` excludes endings. Merges are excluded. Binary paths are skipped. Authors are grouped by email.

## Terms

- **Insertion / deletion.** Lines `git numstat` added or removed in non-merge commits whose author date is inside the window.
- **Net.** Insertions minus deletions.
- **Churn.** Insertions plus deletions.
- **Insert share.** This author's insertions divided by all insertions in that table.
- **Churn share.** This author's churn divided by all churn in that table.
- **Tests.** A path segment `test`, `tests`, or `__tests__`, or a filename matching `*.test.*`, `*.spec.*`, `*_test.*`, or `test_*.*`.
- **Directory.** The first path segment. `(root)` is a file at the repo root.
- **Language.** The file extension, after rename paths like `old => new` are normalized to the new path.
- **Previous period.** The same length of time immediately before the window.
- **Thrash.** Churn whose net is at most 20% of that churn. Growth is a positive net past that line. Shrink is a negative net past that line.
- **Surviving owner.** The author blamed for the most lines that still exist on a hot file.

## License

MIT

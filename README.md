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
bun https://raw.githubusercontent.com/Yussof-Waleed/git-author-churn/main/author-churn-report.ts --last 90d
```

## Report

- Commits, authors, insertions, deletions, net, and the test share of churn
- Concentration: top author, top 3, and how many authors cover 50% and 80%
- Slices: all files, without tests, tests only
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

## License

MIT

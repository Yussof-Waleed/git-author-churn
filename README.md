# git-author-churn

Who changed this repo, and how much.

Git author churn report for any repository: insertions, deletions, test vs application code, and concentration. HTML, Markdown, JSON, or text.

Churn is insertions plus deletions from `git log --numstat`. It measures how much text changed in the window, including lines that were later rewritten or deleted. It is not the number of lines that still exist, and it is not `git blame`.

## Requirements

- [Bun](https://bun.sh)
- `git`
- Run the command inside the repository you want to measure. The tool uses that checkout's root and `.mailmap`.

## Use it

```bash
bunx git-author-churn
bunx git-author-churn --last 90d --format html --out churn.html
bunx git-author-churn --me someone@example.com
```

You can also run the file directly from GitHub:

```bash
bun https://raw.githubusercontent.com/Yussof-Waleed/git-author-churn/main/author-churn-report.ts --last 90d
```

## What you get

- Summary: commits, authors, insertions, deletions, net, and how much of the churn is tests
- Concentration: top author, top 3, and how many authors cover 50% and 80%
- Three slices: all files, without tests, and tests only
- Directories, languages, and months
- An optional person panel when you pass `--me`

HTML tables are sortable. Author tables also filter by name or email, minimum churn share, and the highlighted author.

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

Merges are excluded. Binary paths are skipped. Authors are grouped by email, and `.mailmap` is applied.

## Glossary

- **Insertion / deletion.** Lines git numstat added or removed in non-merge commits whose author date is inside the window.
- **Net.** Insertions minus deletions.
- **Churn.** Insertions plus deletions.
- **Insert share.** This author's insertions divided by all insertions in that table.
- **Churn share.** This author's churn divided by all churn in that table.
- **Tests.** A path segment `test`, `tests`, or `__tests__`, or a filename matching `*.test.*`, `*.spec.*`, `*_test.*`, or `test_*.*`.
- **Without tests.** Counted files that are not tests.
- **Directory.** The first path segment. `(root)` is used when the file sits at the repo root.
- **Language.** The file extension, after rename paths like `old => new` are normalized to the new path.

## License

MIT

#!/usr/bin/env bun

/**
 * Author insertions and deletions for any git repository.
 *
 * Usage:
 *   git-author-churn
 *   git-author-churn --last 90d
 *   git-author-churn --since 2026-04-01 --until 2026-12-17
 *   git-author-churn --format html --out churn.html
 *   git-author-churn --customfiles .md,.json
 *   git-author-churn --me someone@example.com
 *
 * Counts non-merge commits by author date. Same-email names are merged, and
 * `.mailmap` is applied. Nothing is highlighted unless `--me` is passed.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type LineStats = {
	commits: Set<string>
	insertions: number
	deletions: number
}

type SliceKey = 'all' | 'app' | 'tests' | 'generated'

type Motion = 'thrash' | 'growth' | 'shrink'

type Period = 'current' | 'previous' | 'out'

type FileMode = 'default' | 'all' | 'code'

type OutputFormat = 'txt' | 'md' | 'html' | 'json'

type FileFilter = {
	suffixes: string[]
	excludeTests: boolean
	excludeLocales: boolean
}

type MenuChoice = {
	label: string
	suffixes: string[]
	excludeTests?: boolean
	excludeLocales?: boolean
}

type AuthorStats = {
	email: string
	nameCounts: Map<string, number>
	all: LineStats
	app: LineStats
	tests: LineStats
	generated: LineStats
}

type CommitCursor = {
	hash: string
	name: string
	email: string
	month: string
	inRange: boolean
	period: Period
	nameRecorded: boolean
}

type Options = {
	since: string | undefined
	until: string | undefined
	fileMode: FileMode
	me: string | undefined
	format: OutputFormat
	out: string | undefined
	filter: FileFilter
	baseline: string | undefined
	protectedPaths: string[]
	note: boolean
	base: string | undefined
	pr: string | undefined
	repos: string | undefined
	githubOrg: string | undefined
	digest: boolean
	slackWebhook: string | undefined
	emailTo: string | undefined
}

type ChurnBucket = {
	insertions: number
	deletions: number
}

type PathAuthor = {
	email: string
	name: string
	insertions: number
	deletions: number
}

type PathBucket = {
	insertions: number
	deletions: number
	root: string
	relativePath: string
	authors: Map<string, PathAuthor>
}

type Collected = {
	authors: AuthorStats[]
	previousAuthors: AuthorStats[]
	directories: Map<string, ChurnBucket>
	previousDirectories: Map<string, ChurnBucket>
	languages: Map<string, ChurnBucket>
	months: Map<string, ChurnBucket>
	files: Map<string, PathBucket>
	modules: Map<string, PathBucket>
	previousSince: string | null
	previousUntil: string | null
}

type AuthorRow = {
	rank: number
	name: string
	email: string
	you?: true
	commits: number
	insertions: number
	deletions: number
	net: number
	insertShare: number
	churnShare: number
}

type SliceModel = {
	commits: number
	insertions: number
	deletions: number
	net: number
	authors: AuthorRow[]
}

type BucketRow = {
	name: string
	insertions: number
	deletions: number
	net: number
	churnShare: number
}

type MonthRow = {
	month: string
	insertions: number
	deletions: number
	net: number
}

type MeModel =
	| {
			email: string
			found: false
	  }
	| {
			email: string
			found: true
			name: string
			rankAll: string
			rankApp: string
			rankTests: string
			insertShare: number
			deletionShare: number
			churnShare: number
			appChurnShare: number
			testChurnShare: number
			ownAppShare: number
			ownTestShare: number
			all: { insertions: number; deletions: number }
			app: { insertions: number; deletions: number }
			tests: { insertions: number; deletions: number }
	  }

type ReportModel = {
	repo: string
	root: string
	since: string | null
	until: string
	fileMode: FileMode
	exclusions: FileFilter
	commits: number
	authorCount: number
	insertions: number
	deletions: number
	net: number
	testChurnShare: number
	concentration: {
		topAuthorShare: number
		top3Share: number
		authorsForHalf: number
		authorsForEighty: number
	}
	topAuthors: Record<SliceKey, AuthorRow[]>
	directories: BucketRow[]
	languages: BucketRow[]
	months: MonthRow[]
	slices: Record<SliceKey, SliceModel>
	generatedChurnShare: number
	humanConcentration: ReportModel['concentration']
	hotFiles: HotPathRow[]
	hotModules: HotPathRow[]
	protectedFindings: HotPathRow[]
	teams: TeamRow[]
	previous: PreviousModel | null
	missingRepos: string[]
	me?: MeModel
}

type HotPathRow = {
	name: string
	insertions: number
	deletions: number
	net: number
	churnShare: number
	motion: Motion
	authorsForEighty: number
	recentName: string
	recentEmail: string
	survivingOwner: string | null
}

type TeamRow = {
	name: string
	authors: number
	commits: number
	insertions: number
	deletions: number
	net: number
	churnShare: number
	slices: Record<SliceKey, number>
}

type ShareChange = {
	name: string
	email: string
	rank: number | null
	previousRank: number | null
	churnShare: number
	previousChurnShare: number
	delta: number
}

type PreviousModel = {
	since: string
	until: string
	topAuthorShare: number
	topAuthorShareDelta: number
	authors: ShareChange[]
	directories: Array<{
		name: string
		rank: number | null
		previousRank: number | null
		churnShare: number
		previousChurnShare: number
		delta: number
	}>
	slices: Record<
		SliceKey,
		{
			churnShare: number
			previousChurnShare: number
			shareDelta: number
			topAuthorShare: number
			previousTopAuthorShare: number
			delta: number
		}
	>
}

type RepoConfig = {
	teams: Map<string, string[]>
	bots: Set<string>
	generated: string[]
}

const CODE_EXTENSIONS = new Set([
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
	'.py',
	'.go',
	'.rb',
	'.java',
	'.kt',
	'.kts',
	'.rs',
	'.php',
	'.cs',
	'.c',
	'.cc',
	'.cpp',
	'.h',
	'.hpp',
	'.swift',
	'.scala',
	'.ex',
	'.exs',
	'.vue',
	'.svelte',
])
const JUNK_SEGMENTS = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage'])
const LOCKFILES = new Set([
	'package-lock.json',
	'bun.lock',
	'yarn.lock',
	'pnpm-lock.yaml',
	'cargo.lock',
	'gemfile.lock',
])
const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__'])
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const LAST_PATTERN = /^(\d+)([dmy])?$/
const SLICE_TITLES: Record<SliceKey, string> = {
	all: 'All files (tests included)',
	app: 'Without tests',
	tests: 'Tests only',
	generated: 'Bots and generated',
}
const SLICE_KEYS = ['all', 'app', 'tests', 'generated'] as const
const MENU_CHOICES: MenuChoice[] = [
	{ label: 'Markdown (.md .mdx .mdc)', suffixes: ['.md', '.mdx', '.mdc'] },
	{ label: 'JSON (.json)', suffixes: ['.json'] },
	{ label: 'YAML (.yml .yaml)', suffixes: ['.yml', '.yaml'] },
	{ label: 'SQL (.sql)', suffixes: ['.sql'] },
	{ label: 'Styles (.css .scss .less)', suffixes: ['.css', '.scss', '.less'] },
	{ label: 'Images (.svg .png .jpg .jpeg .gif .webp)', suffixes: ['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp'] },
	{ label: 'Snapshots (.snap)', suffixes: ['.snap'] },
	{ label: 'Locales (locales/ or locale/)', suffixes: [], excludeLocales: true },
	{ label: 'Tests', suffixes: [], excludeTests: true },
]
const GLOSSARY: Array<{ term: string; meaning: string }> = [
	{
		term: 'Insertion / deletion',
		meaning:
			'Lines git numstat added or removed in non-merge commits whose author date is inside the window. Binary files are skipped.',
	},
	{ term: 'Net', meaning: 'Insertions minus deletions.' },
	{
		term: 'Churn',
		meaning:
			'Insertions plus deletions. It measures how much text changed, including lines that were later rewritten or deleted. It is not the number of lines that still exist.',
	},
	{ term: 'Insert share', meaning: "This author's insertions divided by all insertions in that table." },
	{ term: 'Churn share', meaning: "This author's churn divided by all churn in that table." },
	{
		term: 'Commit',
		meaning: 'A non-merge commit counts once for a table when it touches at least one counted file in that table.',
	},
	{
		term: 'Tests',
		meaning:
			'A path segment test, tests, or __tests__, or a filename matching *.test.*, *.spec.*, *_test.*, or test_*.*.',
	},
	{ term: 'Without tests', meaning: 'Counted files that are not tests.' },
	{
		term: 'Concentration',
		meaning:
			"Top author's churn share, top 3 combined share, and how many authors (largest first) reach 50% and 80% of churn.",
	},
	{ term: 'Directory', meaning: 'The first path segment. (root) is used when the file sits at the repo root.' },
	{
		term: 'Language',
		meaning: 'The file extension after rename paths like old => new are normalized to the new path.',
	},
	{
		term: 'Previous period',
		meaning: 'The same length of time immediately before the window. Absent when the window starts at the first commit.',
	},
	{
		term: 'Hot path',
		meaning: 'A file or module ranked by churn in the window. A module is the first two path segments.',
	},
	{
		term: 'Thrash / growth / shrink',
		meaning:
			'Thrash is churn with near-zero net. Growth is a positive net. Shrink is a negative net. Near-zero means the net is at most 20% of churn.',
	},
	{
		term: 'Surviving owner',
		meaning: 'The author blamed for the most lines that still exist on a hot file. Recent churn authors can be different people.',
	},
]

let reportLines: string[] = []
let captureReport = false

const options = parseOptions(process.argv.slice(2))
const outcome = execute(options)

if (options.out === undefined) process.stdout.write(outcome.text)
else writeFileSync(options.out, outcome.text)
if (outcome.exitCode !== 0) process.exit(outcome.exitCode)

function parseOptions(argv: string[]): Options {
	let since: string | undefined
	let until: string | undefined
	let last: string | undefined
	let allFiles = false
	let codeOnly = false
	let json = false
	let format: OutputFormat | undefined
	let out: string | undefined
	let me: string | undefined
	let customList: string | undefined
	let customMenu = false
	let baseline: string | undefined
	const protectedPaths: string[] = []
	let note = false
	let base: string | undefined
	let pr: string | undefined
	let repos: string | undefined
	let githubOrg: string | undefined
	let digest = false
	let slackWebhook: string | undefined
	let emailTo: string | undefined

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? ''
		if (arg === '--help' || arg === '-h') {
			printHelp()
			process.exit(0)
		}
		if (arg === '--all-files') {
			allFiles = true
			continue
		}
		if (arg === '--code') {
			codeOnly = true
			continue
		}
		if (arg === '--json') {
			json = true
			continue
		}
		if (arg === '--format') {
			format = parseFormat(requireValue(argv, index, '--format'))
			index += 1
			continue
		}
		if (arg.startsWith('--format=')) {
			format = parseFormat(arg.slice('--format='.length))
			continue
		}
		if (arg === '--out') {
			out = requireValue(argv, index, '--out')
			index += 1
			continue
		}
		if (arg.startsWith('--out=')) {
			out = arg.slice('--out='.length)
			continue
		}
		if (arg === '--customfiles') {
			const next = argv[index + 1]
			if (next === undefined || next.startsWith('--')) customMenu = true
			else {
				customList = next
				index += 1
			}
			continue
		}
		if (arg.startsWith('--customfiles=')) {
			const value = arg.slice('--customfiles='.length)
			if (value.length === 0) customMenu = true
			else customList = value
			continue
		}
		if (arg === '--since') {
			since = requireValue(argv, index, '--since')
			index += 1
			continue
		}
		if (arg.startsWith('--since=')) {
			since = arg.slice('--since='.length)
			continue
		}
		if (arg === '--until') {
			until = requireValue(argv, index, '--until')
			index += 1
			continue
		}
		if (arg.startsWith('--until=')) {
			until = arg.slice('--until='.length)
			continue
		}
		if (arg === '--last') {
			last = requireValue(argv, index, '--last')
			index += 1
			continue
		}
		if (arg.startsWith('--last=')) {
			last = arg.slice('--last='.length)
			continue
		}
		if (arg === '--me') {
			me = requireValue(argv, index, '--me')
			index += 1
			continue
		}
		if (arg.startsWith('--me=')) {
			me = arg.slice('--me='.length)
			continue
		}
		if (arg === '--baseline') {
			baseline = requireValue(argv, index, '--baseline')
			index += 1
			continue
		}
		if (arg.startsWith('--baseline=')) {
			baseline = arg.slice('--baseline='.length)
			continue
		}
		if (arg === '--protected') {
			protectedPaths.push(requireValue(argv, index, '--protected'))
			index += 1
			continue
		}
		if (arg.startsWith('--protected=')) {
			protectedPaths.push(arg.slice('--protected='.length))
			continue
		}
		if (arg === '--note') {
			note = true
			continue
		}
		if (arg === '--base') {
			base = requireValue(argv, index, '--base')
			index += 1
			continue
		}
		if (arg.startsWith('--base=')) {
			base = arg.slice('--base='.length)
			continue
		}
		if (arg === '--pr') {
			pr = requireValue(argv, index, '--pr')
			index += 1
			continue
		}
		if (arg.startsWith('--pr=')) {
			pr = arg.slice('--pr='.length)
			continue
		}
		if (arg === '--repos') {
			repos = requireValue(argv, index, '--repos')
			index += 1
			continue
		}
		if (arg.startsWith('--repos=')) {
			repos = arg.slice('--repos='.length)
			continue
		}
		if (arg === '--github-org') {
			githubOrg = requireValue(argv, index, '--github-org')
			index += 1
			continue
		}
		if (arg.startsWith('--github-org=')) {
			githubOrg = arg.slice('--github-org='.length)
			continue
		}
		if (arg === '--digest') {
			digest = true
			continue
		}
		if (arg === '--slack-webhook') {
			slackWebhook = requireValue(argv, index, '--slack-webhook')
			index += 1
			continue
		}
		if (arg.startsWith('--slack-webhook=')) {
			slackWebhook = arg.slice('--slack-webhook='.length)
			continue
		}
		if (arg === '--email-to') {
			emailTo = requireValue(argv, index, '--email-to')
			index += 1
			continue
		}
		if (arg.startsWith('--email-to=')) {
			emailTo = arg.slice('--email-to='.length)
			continue
		}
		process.stderr.write(`Unknown argument: ${arg}\n`)
		printHelp()
		process.exit(1)
	}

	if (since !== undefined && last !== undefined) {
		process.stderr.write('Use either --since or --last, not both\n')
		process.exit(1)
	}
	if (allFiles && codeOnly) {
		process.stderr.write('Use either --all-files or --code, not both\n')
		process.exit(1)
	}
	if (json && format !== undefined && format !== 'json') {
		process.stderr.write('Use either --json or --format, not both\n')
		process.exit(1)
	}
	if (since !== undefined) assertDate(since, '--since')
	if (until !== undefined) assertDate(until, '--until')
	if (last !== undefined) since = sinceFromLast(last)

	let fileMode: FileMode = 'default'
	if (allFiles) fileMode = 'all'
	if (codeOnly) fileMode = 'code'

	let filter = emptyFilter()
	if (customList !== undefined) filter = parseCustomList(customList)
	if (customMenu) filter = promptExclusions()

	let resolvedFormat: OutputFormat = 'txt'
	if (format !== undefined) resolvedFormat = format
	else if (json) resolvedFormat = 'json'

	return {
		since,
		until,
		fileMode,
		me: me?.toLowerCase(),
		format: resolvedFormat,
		out,
		filter,
		baseline,
		protectedPaths,
		note,
		base,
		pr,
		repos,
		githubOrg,
		digest,
		slackWebhook,
		emailTo,
	}
}

function parseFormat(value: string): OutputFormat {
	const format = value.toLowerCase()
	if (format === 'txt' || format === 'md' || format === 'html' || format === 'json') return format
	process.stderr.write('--format must be txt, md, html, or json\n')
	process.exit(1)
}

function emptyFilter(): FileFilter {
	return { suffixes: [], excludeTests: false, excludeLocales: false }
}

function parseCustomList(raw: string): FileFilter {
	const suffixes = new Set<string>()
	let excludeTests = false
	let excludeLocales = false
	for (const part of raw.split(',')) {
		const token = part.trim().toLowerCase()
		if (token.length === 0) continue
		if (token === 'tests' || token === 'test') {
			excludeTests = true
			continue
		}
		if (token === 'locales' || token === 'locale') {
			excludeLocales = true
			continue
		}
		suffixes.add(token.startsWith('.') ? token : `.${token}`)
	}
	return { suffixes: [...suffixes], excludeTests, excludeLocales }
}

function promptExclusions(): FileFilter {
	if (process.stdin.isTTY !== true) {
		process.stderr.write(
			'--customfiles needs a comma-separated list when stdin is not a terminal. Example: --customfiles .md,.json\n'
		)
		process.exit(1)
	}

	const selected = new Set<number>()
	let cursor = 0
	const stdin = process.stdin
	stdin.setRawMode(true)
	try {
		drawMenu(cursor, selected, true)
		let choosing = true
		while (choosing) {
			const key = readMenuKey()
			switch (key) {
				case '\u0003': {
					stdin.setRawMode(false)
					process.stderr.write('\n')
					process.exit(130)
					break
				}
				case '\r':
				case '\n': {
					choosing = false
					break
				}
				case ' ': {
					if (selected.has(cursor)) selected.delete(cursor)
					else selected.add(cursor)
					break
				}
				case '\u001b[A':
				case 'k': {
					cursor = cursor === 0 ? MENU_CHOICES.length - 1 : cursor - 1
					break
				}
				case '\u001b[B':
				case 'j': {
					cursor = cursor === MENU_CHOICES.length - 1 ? 0 : cursor + 1
					break
				}
				default: {
					break
				}
			}
			if (choosing) drawMenu(cursor, selected, false)
		}
	} finally {
		if (stdin.isTTY === true) stdin.setRawMode(false)
	}

	const filter = filterFromMenu(selected)
	process.stderr.write(`Excluding: ${exclusionLabel(filter)}\n`)
	return filter
}

function readMenuKey(): string {
	const buffer = Buffer.alloc(16)
	const count = readSync(0, buffer, 0, buffer.length, null)
	return buffer.toString('utf8', 0, count)
}

function drawMenu(cursor: number, selected: Set<number>, first: boolean): void {
	if (first === false) process.stderr.write(`\u001b[${MENU_CHOICES.length + 2}A`)
	process.stderr.write('Exclude file types. Up/down moves, space toggles, enter confirms.\u001b[K\n')
	for (const [index, choice] of MENU_CHOICES.entries()) {
		const box = selected.has(index) ? '[x]' : '[ ]'
		const pointer = index === cursor ? '>' : ' '
		process.stderr.write(`${pointer} ${box} ${choice.label}\u001b[K\n`)
	}
	process.stderr.write('Press enter to continue.\u001b[K\n')
}

function filterFromMenu(selected: Set<number>): FileFilter {
	const suffixes = new Set<string>()
	let excludeTests = false
	let excludeLocales = false
	for (const index of selected) {
		const choice = MENU_CHOICES[index]
		if (choice === undefined) continue
		for (const suffix of choice.suffixes) suffixes.add(suffix)
		if (choice.excludeTests === true) excludeTests = true
		if (choice.excludeLocales === true) excludeLocales = true
	}
	return { suffixes: [...suffixes], excludeTests, excludeLocales }
}

function exclusionLabel(filter: FileFilter): string {
	const parts = [...filter.suffixes]
	if (filter.excludeTests) parts.push('tests')
	if (filter.excludeLocales) parts.push('locales')
	if (parts.length === 0) return 'nothing'
	return parts.join(', ')
}

function requireValue(argv: string[], index: number, flag: string): string {
	const value = argv[index + 1]
	if (value === undefined || value.startsWith('--')) {
		process.stderr.write(`${flag} needs a value\n`)
		process.exit(1)
	}
	return value
}

function assertDate(value: string, flag: string): void {
	if (DATE_PATTERN.test(value)) return
	process.stderr.write(`${flag} must be YYYY-MM-DD, got ${value}\n`)
	process.exit(1)
}

function sinceFromLast(token: string): string {
	const match = LAST_PATTERN.exec(token.trim().toLowerCase())
	if (match === null) {
		process.stderr.write('--last must look like 90, 30d, 6m, or 1y\n')
		process.exit(1)
	}
	const amount = Number(match[1])
	const unit = match[2] ?? 'd'
	const date = new Date()
	if (unit === 'd') date.setDate(date.getDate() - amount)
	else if (unit === 'm') date.setMonth(date.getMonth() - amount)
	else date.setFullYear(date.getFullYear() - amount)
	return formatYmd(date)
}

function printHelp(): void {
	writeLine('Usage: git-author-churn [options]')
	writeLine('')
	writeLine('Options:')
	writeLine('  --since <YYYY-MM-DD>   Author-date start, inclusive (default: first commit)')
	writeLine('  --until <YYYY-MM-DD>   Author-date end, inclusive (default: now)')
	writeLine('  --last <n|Nd|Nm|Ny>    Window ending now. Examples: 90, 30d, 6m, 1y')
	writeLine('  --me <email>           Highlight this author. Off unless you pass it')
	writeLine('  --code                 Only common source extensions')
	writeLine('  --all-files            Include lockfiles and build output')
	writeLine('  --customfiles [list]   Exclude endings, or open a menu when the list is omitted')
	writeLine('  --format <kind>        txt, md, html, or json (default: txt)')
	writeLine('  --out <path>           Write the report to a file')
	writeLine('  --json                 Shortcut for --format json')
	writeLine('  --baseline <file>      Exit 1 when concentration or ownership breaks against this JSON report')
	writeLine('  --protected <path>     Fail the baseline when this path is a single owner. Repeatable')
	writeLine('  --note                 Print a pull request note for the current branch')
	writeLine('  --base <ref>           Base ref for --note (default: origin/HEAD, else main or master)')
	writeLine('  --pr <number>          Post the note with gh')
	writeLine('  --repos <dir>          Combine every git checkout directly inside this directory')
	writeLine('  --github-org <name>    Combine cloned repos from this GitHub org. Does not clone')
	writeLine('  --digest               Short compare, five hottest paths, and ownership changes')
	writeLine('  --slack-webhook <url>  Post the digest to Slack')
	writeLine('  --email-to <address>   Send the digest with sendmail')
	writeLine('  --help                 Show this help')
}

function repoRoot(): string {
	const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
	const root = result.stdout.trim()
	if (result.status !== 0 || root.length === 0) {
		process.stderr.write('This directory is not inside a git repository.\n')
		process.exit(1)
	}
	return root
}

function startOfDay(isoDate: string): number {
	const time = Date.parse(`${isoDate}T00:00:00`)
	if (Number.isNaN(time)) {
		process.stderr.write(`Invalid date: ${isoDate}\n`)
		process.exit(1)
	}
	return time
}

function endOfDay(isoDate: string): number {
	const time = Date.parse(`${isoDate}T23:59:59.999`)
	if (Number.isNaN(time)) {
		process.stderr.write(`Invalid date: ${isoDate}\n`)
		process.exit(1)
	}
	return time
}

function shiftDate(isoDate: string, days: number): string {
	const [yearRaw, monthRaw, dayRaw] = isoDate.split('-')
	const date = new Date(Date.UTC(Number(yearRaw), Number(monthRaw) - 1, Number(dayRaw)))
	date.setUTCDate(date.getUTCDate() + days)
	return formatUtcYmd(date)
}

function collect(
	reportOptions: Options,
	rootPath: string,
	fromMs: number | undefined,
	toMs: number,
	previousFrom: number | undefined,
	previousTo: number | undefined,
	config: RepoConfig,
	pathPrefix: string
): Collected {
	const log = readGitLog(reportOptions, rootPath, previousFrom)
	const byEmail = new Map<string, AuthorStats>()
	const previousByEmail = new Map<string, AuthorStats>()
	const directories = new Map<string, ChurnBucket>()
	const previousDirectories = new Map<string, ChurnBucket>()
	const languages = new Map<string, ChurnBucket>()
	const months = new Map<string, ChurnBucket>()
	const files = new Map<string, PathBucket>()
	const modules = new Map<string, PathBucket>()
	let current: CommitCursor | undefined

	for (const line of log.split('\n')) {
		if (line.startsWith('COMMIT\t')) {
			current = parseCommit(line, fromMs, toMs, previousFrom, previousTo)
			continue
		}
		if (current === undefined || current.period === 'out' || line.length === 0) continue
		addNumstatLine(
			{
				byEmail,
				previousByEmail,
				directories,
				previousDirectories,
				languages,
				months,
				files,
				modules,
				config,
				rootPath,
				pathPrefix,
			},
			current,
			line,
			reportOptions.fileMode,
			reportOptions.filter
		)
	}

	return {
		authors: [...byEmail.values()],
		previousAuthors: [...previousByEmail.values()],
		directories,
		previousDirectories,
		languages,
		months,
		files,
		modules,
		previousSince: previousFrom === undefined ? null : formatInstant(previousFrom),
		previousUntil: previousTo === undefined ? null : formatInstant(previousTo),
	}
}

function readGitLog(reportOptions: Options, rootPath: string, previousFrom: number | undefined): string {
	const args = [
		'-C',
		rootPath,
		'log',
		'--use-mailmap',
		'--no-merges',
		'--pretty=format:COMMIT%x09%H%x09%an%x09%ae%x09%aI',
		'--numstat',
	]
	const since = previousFrom === undefined ? reportOptions.since : formatInstant(previousFrom).slice(0, 10)
	if (since !== undefined) args.push(`--since=${shiftDate(since, -2)}`)
	if (reportOptions.until !== undefined) args.push(`--until=${shiftDate(reportOptions.until, 2)}`)

	const result = spawnSync('git', args, {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	})
	if (result.status !== 0) {
		process.stderr.write(result.stderr || 'git log failed\n')
		process.exit(1)
	}
	return result.stdout
}

function parseCommit(
	line: string,
	fromMs: number | undefined,
	toMs: number,
	previousFrom: number | undefined,
	previousTo: number | undefined
): CommitCursor {
	const parts = line.split('\t')
	const hash = parts[1] ?? ''
	const authoredAtRaw = parts.at(-1) ?? ''
	const email = (parts.at(-2) ?? '').toLowerCase()
	const name = parts.slice(2, -2).join('\t').trim() || email || '(unknown)'
	const authoredAt = Date.parse(authoredAtRaw)
	const period = classifyPeriod(authoredAt, fromMs, toMs, previousFrom, previousTo)

	return {
		hash,
		name,
		email: email || '(none)',
		month: period === 'current' ? monthKey(authoredAt) : '',
		inRange: period !== 'out',
		period,
		nameRecorded: false,
	}
}

function classifyPeriod(
	authoredAt: number,
	fromMs: number | undefined,
	toMs: number,
	previousFrom: number | undefined,
	previousTo: number | undefined
): Period {
	if (Number.isNaN(authoredAt)) return 'out'
	if ((fromMs === undefined || authoredAt >= fromMs) && authoredAt <= toMs) return 'current'
	if (
		previousFrom !== undefined &&
		previousTo !== undefined &&
		authoredAt >= previousFrom &&
		authoredAt <= previousTo
	) {
		return 'previous'
	}
	return 'out'
}

type ScanContext = {
	byEmail: Map<string, AuthorStats>
	previousByEmail: Map<string, AuthorStats>
	directories: Map<string, ChurnBucket>
	previousDirectories: Map<string, ChurnBucket>
	languages: Map<string, ChurnBucket>
	months: Map<string, ChurnBucket>
	files: Map<string, PathBucket>
	modules: Map<string, PathBucket>
	config: RepoConfig
	rootPath: string
	pathPrefix: string
}

function addNumstatLine(
	scan: ScanContext,
	current: CommitCursor,
	line: string,
	fileMode: FileMode,
	filter: FileFilter
): void {
	const [addedRaw, deletedRaw, ...pathParts] = line.split('\t')
	if (addedRaw === undefined || deletedRaw === undefined || pathParts.length === 0) return
	if (addedRaw === '-' || deletedRaw === '-') return

	const insertions = Number(addedRaw)
	const deletions = Number(deletedRaw)
	if (!Number.isInteger(insertions) || !Number.isInteger(deletions)) return
	if (insertions === 0 && deletions === 0) return

	const filePath = normalizeGitPath(pathParts.join('\t'))
	if (includePath(filePath, fileMode, filter) === false) return

	if (current.period === 'previous') {
		const author = authorFor(scan.previousByEmail, current)
		const testFile = isTestPath(filePath)
		addLines(author.all, current.hash, insertions, deletions)
		addLines(testFile ? author.tests : author.app, current.hash, insertions, deletions)
		if (isBotEmail(current.email, scan.config.bots) || isGeneratedPath(filePath, scan.config.generated)) {
			addLines(author.generated, current.hash, insertions, deletions)
		}
		addBucket(scan.previousDirectories, `${scan.pathPrefix}${directoryOf(filePath)}`, insertions, deletions)
		return
	}

	const author = authorFor(scan.byEmail, current)
	const testFile = isTestPath(filePath)
	const generatedLine = isBotEmail(current.email, scan.config.bots) || isGeneratedPath(filePath, scan.config.generated)
	addLines(author.all, current.hash, insertions, deletions)
	addLines(testFile ? author.tests : author.app, current.hash, insertions, deletions)
	if (generatedLine) addLines(author.generated, current.hash, insertions, deletions)
	const displayPath = `${scan.pathPrefix}${filePath}`
	addBucket(scan.directories, `${scan.pathPrefix}${directoryOf(filePath)}`, insertions, deletions)
	addBucket(scan.languages, extensionOf(filePath), insertions, deletions)
	addBucket(scan.months, current.month, insertions, deletions)
	addPath(scan.files, displayPath, scan.rootPath, filePath, current, insertions, deletions)
	addPath(
		scan.modules,
		`${scan.pathPrefix}${moduleOf(filePath)}`,
		scan.rootPath,
		moduleOf(filePath),
		current,
		insertions,
		deletions
	)
}

function authorFor(byEmail: Map<string, AuthorStats>, current: CommitCursor): AuthorStats {
	const existing = byEmail.get(current.email)
	const author = existing ?? {
		email: current.email,
		nameCounts: new Map<string, number>(),
		all: emptyStats(),
		app: emptyStats(),
		tests: emptyStats(),
		generated: emptyStats(),
	}
	if (existing === undefined) byEmail.set(current.email, author)
	if (!current.nameRecorded) {
		author.nameCounts.set(current.name, (author.nameCounts.get(current.name) ?? 0) + 1)
		current.nameRecorded = true
	}
	return author
}

function emptyStats(): LineStats {
	return {
		commits: new Set<string>(),
		insertions: 0,
		deletions: 0,
	}
}

function addLines(stats: LineStats, hash: string, insertions: number, deletions: number): void {
	stats.commits.add(hash)
	stats.insertions += insertions
	stats.deletions += deletions
}

function addBucket(buckets: Map<string, ChurnBucket>, key: string, insertions: number, deletions: number): void {
	const existing = buckets.get(key)
	if (existing === undefined) {
		buckets.set(key, { insertions, deletions })
		return
	}
	existing.insertions += insertions
	existing.deletions += deletions
}

function normalizeGitPath(filePath: string): string {
	const arrow = filePath.indexOf(' => ')
	if (arrow === -1) return filePath
	const left = filePath.slice(0, arrow)
	const right = filePath.slice(arrow + 4)
	const brace = left.lastIndexOf('{')
	if (brace === -1 || !right.includes('}')) return right

	const close = right.indexOf('}')
	let prefix = left.slice(0, brace)
	const newMiddle = right.slice(0, close)
	const suffix = right.slice(close + 1)
	if (newMiddle.length === 0 && prefix.endsWith('/')) prefix = prefix.slice(0, -1)
	return `${prefix}${newMiddle}${suffix}`
}

function includePath(filePath: string, fileMode: FileMode, filter: FileFilter): boolean {
	if (fileMode !== 'all' && isJunk(filePath)) return false
	if (fileMode === 'code' && isCodeFile(filePath) === false) return false
	if (isCustomExcluded(filePath, filter)) return false
	return true
}

function isCustomExcluded(filePath: string, filter: FileFilter): boolean {
	if (filter.excludeTests && isTestPath(filePath)) return true
	if (filter.excludeLocales && isLocalePath(filePath)) return true
	const lower = filePath.toLowerCase()
	for (const suffix of filter.suffixes) {
		if (lower.endsWith(suffix)) return true
	}
	return false
}

function isLocalePath(filePath: string): boolean {
	const parts = filePath.split('/')
	for (const part of parts.slice(0, -1)) {
		const name = part.toLowerCase()
		if (name === 'locale' || name === 'locales') return true
	}
	return false
}

function isJunk(filePath: string): boolean {
	const parts = filePath.split('/')
	const base = (parts.at(-1) ?? filePath).toLowerCase()
	if (LOCKFILES.has(base)) return true
	if (base.endsWith('.min.js') || base.endsWith('.map')) return true
	for (const part of parts.slice(0, -1)) {
		if (JUNK_SEGMENTS.has(part.toLowerCase())) return true
	}
	return false
}

function isCodeFile(filePath: string): boolean {
	return CODE_EXTENSIONS.has(extensionOf(filePath))
}

function isTestPath(filePath: string): boolean {
	const parts = filePath.split('/')
	const fileName = (parts.at(-1) ?? filePath).toLowerCase()
	for (const part of parts.slice(0, -1)) {
		if (TEST_SEGMENTS.has(part.toLowerCase())) return true
	}
	if (fileName.includes('.test.') || fileName.includes('.spec.')) return true
	if (/_test\.[^.]+$/.test(fileName)) return true
	return /^test_.+\./.test(fileName)
}

function directoryOf(filePath: string): string {
	const slash = filePath.indexOf('/')
	if (slash === -1) return '(root)'
	return filePath.slice(0, slash)
}

function extensionOf(filePath: string): string {
	const base = filePath.slice(filePath.lastIndexOf('/') + 1)
	const dot = base.lastIndexOf('.')
	if (dot <= 0) return '(none)'
	return base.slice(dot).toLowerCase()
}

function buildReport(
	collected: Collected,
	reportOptions: Options,
	rootPath: string,
	toMs: number,
	config: RepoConfig
): ReportModel {
	const humans = collected.authors.filter((author) => isBotEmail(author.email, config.bots) === false)
	const teamAll = sumSlice(collected.authors, 'all')
	const teamTests = sumSlice(collected.authors, 'tests')
	const teamGenerated = sumSlice(collected.authors, 'generated')
	const allChurn = absoluteChurn(teamAll)
	const humanAll = sumSlice(humans, 'all')
	const humanChurn = absoluteChurn(humanAll)
	const slices = {
		all: sliceModel(collected.authors, 'all', reportOptions.me),
		app: sliceModel(collected.authors, 'app', reportOptions.me),
		tests: sliceModel(collected.authors, 'tests', reportOptions.me),
		generated: sliceModel(collected.authors, 'generated', reportOptions.me),
	}
	const hotFiles = hotRows(collected.files, allChurn, true)
	const hotModules = hotRows(collected.modules, allChurn, false)
	const report: ReportModel = {
		repo: baseName(rootPath),
		root: rootPath,
		since: reportOptions.since ?? null,
		until: reportOptions.until ?? formatInstant(toMs),
		fileMode: reportOptions.fileMode,
		exclusions: reportOptions.filter,
		commits: teamAll.commits.size,
		authorCount: slices.all.authors.length,
		insertions: teamAll.insertions,
		deletions: teamAll.deletions,
		net: teamAll.insertions - teamAll.deletions,
		testChurnShare: percentNumber(absoluteChurn(teamTests), allChurn),
		concentration: concentrationOf(collected.authors, allChurn),
		generatedChurnShare: percentNumber(absoluteChurn(teamGenerated), allChurn),
		humanConcentration: concentrationOf(humans, humanChurn),
		topAuthors: {
			all: slices.all.authors.slice(0, 5),
			app: slices.app.authors.slice(0, 5),
			tests: slices.tests.authors.slice(0, 5),
			generated: slices.generated.authors.slice(0, 5),
		},
		directories: bucketRows(collected.directories, allChurn).slice(0, 8),
		languages: bucketRows(collected.languages, allChurn),
		months: monthRows(collected.months),
		slices,
		hotFiles,
		hotModules,
		protectedFindings: protectedFindings(collected, reportOptions.protectedPaths, allChurn),
		teams: teamRows(collected.authors, config.teams, config.bots, allChurn),
		previous: previousModel(collected, config.bots),
		missingRepos: [],
	}
	if (reportOptions.me !== undefined) report.me = meModel(collected.authors, reportOptions.me)
	return report
}

function concentrationOf(authorList: AuthorStats[], totalChurn: number): ReportModel['concentration'] {
	return {
		topAuthorShare: topShare(authorList, 1, totalChurn),
		top3Share: topShare(authorList, 3, totalChurn),
		authorsForHalf: authorsToCover(authorList, 0.5, totalChurn),
		authorsForEighty: authorsToCover(authorList, 0.8, totalChurn),
	}
}

function sliceModel(authorList: AuthorStats[], slice: SliceKey, me: string | undefined): SliceModel {
	const team = sumSlice(authorList, slice)
	const teamChurn = absoluteChurn(team)
	return {
		commits: team.commits.size,
		insertions: team.insertions,
		deletions: team.deletions,
		net: team.insertions - team.deletions,
		authors: ranked(authorList, slice).map((author, index) => {
			const stats = author[slice]
			const row: AuthorRow = {
				rank: index + 1,
				name: displayName(author),
				email: author.email,
				commits: stats.commits.size,
				insertions: stats.insertions,
				deletions: stats.deletions,
				net: stats.insertions - stats.deletions,
				insertShare: percentNumber(stats.insertions, team.insertions),
				churnShare: percentNumber(absoluteChurn(stats), teamChurn),
			}
			if (me !== undefined && author.email === me) row.you = true
			return row
		}),
	}
}

function bucketRows(buckets: Map<string, ChurnBucket>, totalChurn: number): BucketRow[] {
	const rows: BucketRow[] = []
	for (const [name, bucket] of buckets) {
		const churn = bucket.insertions + bucket.deletions
		if (churn === 0) continue
		rows.push({
			name,
			insertions: bucket.insertions,
			deletions: bucket.deletions,
			net: bucket.insertions - bucket.deletions,
			churnShare: percentNumber(churn, totalChurn),
		})
	}
	rows.sort((left, right) => {
		const delta = right.insertions + right.deletions - (left.insertions + left.deletions)
		if (delta !== 0) return delta
		return left.name.localeCompare(right.name)
	})
	return rows
}

function monthRows(months: Map<string, ChurnBucket>): MonthRow[] {
	const rows: MonthRow[] = []
	for (const [month, bucket] of months) {
		rows.push({
			month,
			insertions: bucket.insertions,
			deletions: bucket.deletions,
			net: bucket.insertions - bucket.deletions,
		})
	}
	rows.sort((left, right) => left.month.localeCompare(right.month))
	return rows
}

function meModel(authorList: AuthorStats[], email: string): MeModel {
	const you = authorList.find((author) => author.email === email)
	if (you === undefined) return { email, found: false }

	const teamAll = sumSlice(authorList, 'all')
	const teamApp = sumSlice(authorList, 'app')
	const teamTests = sumSlice(authorList, 'tests')
	const yourChurn = absoluteChurn(you.all)
	const yourApp = absoluteChurn(you.app)
	const yourTests = absoluteChurn(you.tests)

	return {
		email,
		found: true,
		name: displayName(you),
		rankAll: rankLabel(authorList, 'all', email),
		rankApp: rankLabel(authorList, 'app', email),
		rankTests: rankLabel(authorList, 'tests', email),
		insertShare: percentNumber(you.all.insertions, teamAll.insertions),
		deletionShare: percentNumber(you.all.deletions, teamAll.deletions),
		churnShare: percentNumber(yourChurn, absoluteChurn(teamAll)),
		appChurnShare: percentNumber(yourApp, absoluteChurn(teamApp)),
		testChurnShare: percentNumber(yourTests, absoluteChurn(teamTests)),
		ownAppShare: percentNumber(yourApp, yourChurn),
		ownTestShare: percentNumber(yourTests, yourChurn),
		all: { insertions: you.all.insertions, deletions: you.all.deletions },
		app: { insertions: you.app.insertions, deletions: you.app.deletions },
		tests: { insertions: you.tests.insertions, deletions: you.tests.deletions },
	}
}

function topShare(authorList: AuthorStats[], count: number, totalChurn: number): number {
	let churn = 0
	const rows = ranked(authorList, 'all')
	for (const author of rows.slice(0, count)) churn += absoluteChurn(author.all)
	return percentNumber(churn, totalChurn)
}

function topSliceShare(authorList: AuthorStats[], slice: SliceKey): number {
	const total = absoluteChurn(sumSlice(authorList, slice))
	const first = ranked(authorList, slice)[0]
	if (first === undefined) return 0
	return percentNumber(absoluteChurn(first[slice]), total)
}

function authorsToCover(authorList: AuthorStats[], fraction: number, totalChurn: number): number {
	if (totalChurn === 0) return 0
	let covered = 0
	let count = 0
	for (const author of ranked(authorList, 'all')) {
		covered += absoluteChurn(author.all)
		count += 1
		if (covered / totalChurn >= fraction) return count
	}
	return count
}

function renderReport(report: ReportModel, format: OutputFormat): string {
	if (format === 'json') return `${JSON.stringify(report, null, 2)}\n`
	if (format === 'md') return renderMd(report)
	if (format === 'html') return renderHtml(report)
	return renderTxt(report)
}

function execute(reportOptions: Options): { text: string; exitCode: number } {
	const untilMs = reportOptions.until === undefined ? Date.now() : endOfDay(reportOptions.until)
	const sinceMs = reportOptions.since === undefined ? undefined : startOfDay(reportOptions.since)
	if (sinceMs !== undefined && sinceMs > untilMs) {
		process.stderr.write('--since must be on or before --until\n')
		process.exit(1)
	}
	const roots = resolveRoots(reportOptions)
	if (roots.present.length === 0) {
		process.stderr.write('No git repositories to report.\n')
		if (roots.missing.length > 0) process.stderr.write(`Not cloned: ${roots.missing.join(', ')}\n`)
		process.exit(1)
	}
	const previous = previousBounds(reportOptions.since, sinceMs, untilMs)
	const parts = roots.present.map((rootPath) => {
		const config = loadConfig(rootPath)
		const prefix = roots.present.length === 1 ? '' : `${baseName(rootPath)}/`
		return collect(
			reportOptions,
			rootPath,
			sinceMs,
			untilMs,
			previous?.from,
			previous?.to,
			config,
			prefix
		)
	})
	const collected = parts.length === 1 ? parts[0] : mergeCollected(parts)
	if (collected === undefined) {
		process.stderr.write('No git repositories to report.\n')
		process.exit(1)
	}
	const config = mergeConfigs(roots.present)
	const report = buildReport(collected, reportOptions, roots.present[0] ?? '.', untilMs, config)
	if (roots.present.length > 1) report.repo = reportOptions.githubOrg ?? baseName(reportOptions.repos ?? report.repo)
	report.missingRepos = roots.missing
	const gate = reportOptions.baseline === undefined ? [] : baselineFailures(report, reportOptions)
	for (const reason of gate) process.stderr.write(`${reason}\n`)
	let text = reportOptions.digest ? renderDigest(report) : renderReport(report, reportOptions.format)
	if (reportOptions.note) {
		const noteRoot = roots.present[0] ?? '.'
		const note = pullRequestNote(
			reportOptions,
			noteRoot,
			collected,
			roots.present.length === 1 ? '' : `${baseName(noteRoot)}/`
		)
		if (reportOptions.pr !== undefined) postPullRequestNote(noteRoot, reportOptions.pr, note)
		const withReport = reportOptions.digest || reportOptions.format === 'txt' || reportOptions.format === 'md'
		if (withReport) text = `${note}\n${text}`
		else process.stderr.write(`${note}\n`)
	}
	const digest = renderDigest(report)
	if (reportOptions.slackWebhook !== undefined) postSlack(reportOptions.slackWebhook, digest)
	if (reportOptions.emailTo !== undefined) sendDigest(reportOptions.emailTo, digest)
	return { text, exitCode: gate.length === 0 ? 0 : 1 }
}

function renderTxt(report: ReportModel): string {
	reportLines = []
	captureReport = true
	try {
		writeLine('How to read this')
		writeLine(scopeParagraph(report))
		writeLine('')
		for (const entry of GLOSSARY) {
			writeLine(entry.term)
			writeLine(`  ${entry.meaning}`)
		}
		writeLine('')
		printReport(report)
	} finally {
		captureReport = false
	}
	return `${reportLines.join('\n')}\n`
}

function scopeParagraph(report: ReportModel): string {
	const sinceLabel = report.since ?? 'the first commit'
	return `Window: ${sinceLabel} through ${report.until} (author date). Files: ${fileModeLabel(report.fileMode)}. ${exclusionSummary(report)} Merges are excluded. Authors are grouped by email, and .mailmap is applied.`
}

function exclusionSummary(report: ReportModel): string {
	const parts: string[] = []
	if (report.exclusions.suffixes.length > 0) parts.push(`endings ${report.exclusions.suffixes.join(', ')}`)
	if (report.exclusions.excludeTests) parts.push('test files')
	if (report.exclusions.excludeLocales) parts.push('locale paths')
	if (parts.length === 0) return 'No extra endings were excluded.'
	return `Also excluded: ${parts.join('; ')}.`
}

function renderMd(report: ReportModel): string {
	const lines: string[] = []
	lines.push(`# Author churn — ${report.repo}`, '')
	lines.push('## How to read this', '', scopeParagraph(report), '')
	for (const entry of GLOSSARY) lines.push(`**${entry.term}.** ${entry.meaning}`, '')
	lines.push('## Summary', '')
	lines.push(`- Repo: ${report.repo}`)
	lines.push(`- Path: ${report.root}`)
	lines.push(`- Commits: ${formatCount(report.commits)}`)
	lines.push(`- Authors: ${formatCount(report.authorCount)}`)
	lines.push(
		`- Lines: +${formatCount(report.insertions)} / -${formatCount(report.deletions)} (net ${formatSigned(report.net)})`
	)
	lines.push(`- Tests are ${formatShare(report.testChurnShare)} of absolute churn.`)
	lines.push(`- Bots and generated paths are ${formatShare(report.generatedChurnShare)} of absolute churn.`)
	lines.push(`- ${concentrationSentence(report)}`)
	lines.push(`- Humans only: ${humanConcentrationSentence(report)}`, '')
	lines.push(...markdownPrevious(report))
	lines.push('## Hot files', '', markdownHot(report.hotFiles), '')
	lines.push('## Hot modules', '', markdownHot(report.hotModules), '')
	if (report.teams.length > 0) lines.push('## Teams', '', markdownTeams(report.teams), '')
	if (report.missingRepos.length > 0) lines.push(`Not cloned: ${report.missingRepos.join(', ')}`, '')
	lines.push(...meLines(report).map((line) => (line.length === 0 ? '' : line)))
	if (report.me !== undefined) lines.push('')
	for (const slice of SLICE_KEYS) {
		lines.push(`## Top 5 ${SLICE_TITLES[slice].toLowerCase()}`, '')
		lines.push(markdownAuthorList(report.topAuthors[slice]), '')
	}
	lines.push('## Directories', '', markdownBuckets(report.directories, 'Directory'), '')
	lines.push('## Languages', '', markdownBuckets(report.languages, 'Extension'), '')
	lines.push('## Months', '', markdownMonths(report.months), '')
	for (const slice of SLICE_KEYS) {
		lines.push(`## ${SLICE_TITLES[slice]}`, '', markdownSlice(report.slices[slice]), '')
	}
	return `${lines.join('\n')}\n`
}

function renderHtml(report: ReportModel): string {
	const htmlStyle = `
:root { color-scheme: light; }
body { margin: 0; background: #f6f3ee; color: #1c1917; font: 16px/1.5 Georgia, "Iowan Old Style", Palatino, serif; }
.banner { background: #243028; color: #f6f3ee; padding: 2.4rem 1.5rem 3.2rem; }
.banner h1, h2, h3, h4, .stat span, th, .rank-badge { font-family: "Avenir Next", "Segoe UI", sans-serif; }
.eyebrow { margin: 0; letter-spacing: 0.14em; text-transform: uppercase; font-size: 0.75rem; color: #d6c4a3; }
.banner h1 { margin: 0.3rem 0 0.4rem; font-size: 2.1rem; line-height: 1.15; }
.banner p { margin: 0.15rem 0; }
.path, .window { color: #d9d3c7; overflow-wrap: anywhere; }
.wrap { max-width: 1120px; margin: -1.6rem auto 3rem; padding: 0 1.25rem; }
.contents { position: sticky; top: 0.6rem; z-index: 4; display: flex; flex-wrap: wrap; gap: 0.35rem 0.85rem; margin: 0 0 1rem; padding: 0.7rem 0.9rem; background: #fffdfb; border: 1px solid #e6e0d6; border-radius: 14px; }
.contents a { color: #243028; font-family: "Avenir Next", "Segoe UI", sans-serif; font-size: 0.78rem; letter-spacing: 0.04em; text-transform: uppercase; text-decoration: none; }
.card { background: #fffdfb; border: 1px solid #e6e0d6; border-radius: 14px; padding: 1.15rem 1.2rem 0.6rem; margin: 0 0 1rem; box-shadow: 0 8px 24px rgba(36, 48, 40, 0.05); min-width: 0; }
h2 { margin: 0 0 0.8rem; font-size: 1.15rem; }
h3 { margin: 1.1rem 0 0.35rem; font-size: 0.95rem; }
details.card > summary { cursor: pointer; margin: 0 0 0.8rem; font-family: "Avenir Next", "Segoe UI", sans-serif; font-size: 1.15rem; }
details.card:not([open]) > summary { margin-bottom: 0.2rem; }
.empty { margin: 0.2rem 0 0.8rem; color: #3f3a34; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.75rem; }
.stat { background: #faf7f2; border-radius: 12px; padding: 0.8rem 0.9rem 0.7rem; }
.stat span { display: block; font-size: 0.72rem; letter-spacing: 0.06em; text-transform: uppercase; color: #57534e; }
.stat strong { display: block; margin-top: 0.2rem; font-size: 1.35rem; font-variant-numeric: tabular-nums; }
.plus strong, strong.plus, td.plus { color: #1f6b45; }
.minus strong, strong.minus, td.minus { color: #9a3412; }
.note { color: #3f3a34; }
.table-block { min-width: 0; }
.table-scroll { overflow-x: auto; max-width: 100%; margin: 0.4rem 0 0.8rem; }
.table-scroll table { width: max-content; min-width: 100%; margin: 0; border-collapse: separate; border-spacing: 0; }
table { width: 100%; border-collapse: collapse; margin: 0.4rem 0 0.8rem; }
th, td { padding: 0.45rem 0.55rem; border-bottom: 1px solid #efe8dc; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
th.name, td.name { text-align: left; white-space: normal; overflow-wrap: anywhere; max-width: min(22rem, 70vw); }
th { background: #efe8dc; color: #3f3a34; font-size: 0.78rem; letter-spacing: 0.03em; }
.table-scroll th:first-child, .table-scroll td:first-child { position: sticky; left: 0; z-index: 1; box-shadow: 8px 0 8px -8px rgba(36, 48, 40, 0.28); }
.table-scroll td:first-child { background: #fffdfb; }
.table-scroll th:first-child { background: #efe8dc; z-index: 2; }
tbody tr:hover { background: #faf6f0; }
.table-scroll tbody tr:hover td:first-child { background: #faf6f0; }
tr.you { background: #f3ead6; }
tr.you:hover { background: #efe2c8; }
.table-scroll tr.you td:first-child { background: #f3ead6; }
.table-scroll tr.you:hover td:first-child { background: #efe2c8; }
.glossary { display: grid; gap: 0.9rem; }
.glossary article { margin: 0; }
.glossary h3 { margin: 0; font-size: 0.95rem; color: #243028; }
.glossary p { margin: 0.2rem 0 0; color: #44403c; }
ol { margin: 0.2rem 0 0.8rem; padding-left: 1.2rem; }
.person { margin-top: 0.4rem; padding-top: 0.9rem; border-top: 1px solid #e6e0d6; }
.person-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 1rem; }
.person-head h3 { margin: 0; font-size: 1.35rem; }
.person-head .email { margin: 0.15rem 0 0; color: #57534e; }
.rank-badge { margin: 0; background: #243028; color: #f6f3ee; border-radius: 999px; padding: 0.35rem 0.8rem; white-space: nowrap; }
.person-slices { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0.75rem; margin-top: 0.85rem; }
.person-slices article { background: #faf7f2; border-radius: 12px; padding: 0.75rem 0.85rem; }
.person-slices h4 { margin: 0; font-size: 0.72rem; letter-spacing: 0.06em; text-transform: uppercase; color: #57534e; }
.person-slices .slice-rank { margin: 0.15rem 0 0.45rem; font-weight: 700; }
.metric { display: flex; justify-content: space-between; gap: 0.75rem; font-variant-numeric: tabular-nums; }
.metric span { color: #57534e; }
.split { margin: 0.9rem 0 0.4rem; }
.split-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: #efe8dc; }
.split-bar .app { background: #243028; }
.split-bar .tests { background: #c4a574; }
.split p { margin: 0.35rem 0 0; color: #3f3a34; }
.table-tools { display: flex; flex-wrap: wrap; gap: 0.55rem; align-items: end; margin: 0 0 0.75rem; }
.table-tools label { display: grid; gap: 0.2rem; min-width: 0; flex: 1 1 10rem; max-width: 16rem; font-family: "Avenir Next", "Segoe UI", sans-serif; font-size: 0.72rem; letter-spacing: 0.05em; text-transform: uppercase; color: #57534e; }
.table-tools input[type="search"], .table-tools input[type="number"] { width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; padding: 0.4rem 0.55rem; border: 1px solid #d9d1c4; border-radius: 8px; background: #fff; color: #1c1917; font: 0.95rem/1.2 Georgia, "Iowan Old Style", Palatino, serif; }
.table-tools .check { display: flex; align-items: center; gap: 0.4rem; padding-bottom: 0.35rem; text-transform: none; letter-spacing: 0; font-size: 0.9rem; color: #3f3a34; }
.table-tools .status { margin-left: auto; padding-bottom: 0.4rem; color: #57534e; font-size: 0.85rem; }
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { background: #e5d9c7; }
th.sortable .arrow { margin-left: 0.25rem; opacity: 0.35; }
th.sortable.asc .arrow, th.sortable.desc .arrow { opacity: 1; }
th.sortable.asc .arrow::after { content: " ▲"; }
th.sortable.desc .arrow::after { content: " ▼"; }
th.sortable .arrow::after { content: " ↕"; font-size: 0.75em; }
tr.hidden-row { display: none; }
@media (min-width: 800px) { .glossary { grid-template-columns: 1fr 1fr; } }
@media (max-width: 700px) { th.name, td.name { max-width: 12rem; } }
`
	const sinceLabel = report.since ?? 'the first commit'
	const stats = [
		statCard('Commits', formatCount(report.commits), ''),
		statCard('Authors', formatCount(report.authorCount), ''),
		statCard('Insertions', `+${formatCount(report.insertions)}`, 'plus'),
		statCard('Deletions', `-${formatCount(report.deletions)}`, 'minus'),
		statCard('Net', `${formatSigned(report.net)} ${motionOf(report.insertions, report.deletions)}`, toneClass(report.net)),
		statCard('Tests', formatShare(report.testChurnShare), ''),
		statCard('Generated', formatShare(report.generatedChurnShare), ''),
	].join('')
	const cards: Array<{ id: string; label: string; html: string }> = [
		{
			id: 'summary',
			label: 'Summary',
			html: `<section class="card" id="summary"><h2>Summary</h2><div class="stats">${stats}</div>${htmlConcentration(report)}${htmlMe(report)}</section>`,
		},
		{
			id: 'hot-files',
			label: 'Hot files',
			html: `<section class="card" id="hot-files"><h2>Hot files</h2>${htmlHot(report.hotFiles)}</section>`,
		},
		{
			id: 'hot-modules',
			label: 'Hot modules',
			html: `<section class="card" id="hot-modules"><h2>Hot modules</h2>${htmlHot(report.hotModules)}</section>`,
		},
	]
	if (report.previous !== null) {
		cards.push({
			id: 'previous',
			label: 'Compare',
			html: `<section class="card" id="previous"><h2>Previous period</h2>${htmlPrevious(report)}</section>`,
		})
	}
	if (report.teams.length > 0) {
		cards.push({
			id: 'teams',
			label: 'Teams',
			html: `<section class="card" id="teams"><h2>Teams</h2>${htmlTeams(report.teams)}</section>`,
		})
	}
	if (report.missingRepos.length > 0) {
		cards.push({
			id: 'missing',
			label: 'Not cloned',
			html: `<section class="card" id="missing"><h2>Not cloned</h2><p>${escapeHtml(report.missingRepos.join(', '))}</p></section>`,
		})
	}
	for (const slice of SLICE_KEYS) {
		cards.push({
			id: `slice-${slice}`,
			label: sliceNavLabel(slice),
			html: `<section class="card" id="slice-${slice}"><h2>${escapeHtml(SLICE_TITLES[slice])}</h2>${htmlSlice(report.slices[slice])}</section>`,
		})
	}
	cards.push(
		{
			id: 'directories',
			label: 'Directories',
			html: `<section class="card" id="directories"><h2>Directories</h2>${htmlBuckets(report.directories, 'Directory')}</section>`,
		},
		{
			id: 'languages',
			label: 'Languages',
			html: `<section class="card" id="languages"><h2>Languages</h2>${htmlBuckets(report.languages, 'Extension')}</section>`,
		},
		{
			id: 'months',
			label: 'Months',
			html: `<section class="card" id="months"><h2>Months</h2>${htmlMonths(report.months)}</section>`,
		}
	)
	const glossary = GLOSSARY.map(
		(entry) => `<article><h3>${escapeHtml(entry.term)}</h3><p>${escapeHtml(entry.meaning)}</p></article>`
	).join('')
	const howToRead = `<details class="card" id="how-to-read"><summary>How to read this</summary><p>${escapeHtml(scopeParagraph(report))}</p><div class="glossary">${glossary}</div></details>`
	const navItems = [...cards.map((card) => ({ id: card.id, label: card.label })), { id: 'how-to-read', label: 'How to read' }]
	const nav = `<nav class="contents">${navItems.map((item) => `<a href="#${item.id}">${escapeHtml(item.label)}</a>`).join('')}</nav>`
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Author churn — ${escapeHtml(report.repo)}</title>
<style>${htmlStyle}</style>
</head>
<body>
<header class="banner">
<p class="eyebrow">Author churn</p>
<h1>${escapeHtml(report.repo)}</h1>
<p class="path">${escapeHtml(report.root)}</p>
<p class="window">${escapeHtml(sinceLabel)} through ${escapeHtml(report.until)}</p>
</header>
<main class="wrap">
${nav}
${cards.map((card) => card.html).join('\n')}
${howToRead}
</main>
<script>${htmlTableScript()}</script>
</body>
</html>
`
}

function htmlTableScript(): string {
	return `(() => {
  const parseSort = (value) => {
    if (value === undefined || value === null || value === '') return { kind: 'empty', value: 0 };
    const number = Number(value);
    if (!Number.isNaN(number)) return { kind: 'number', value: number };
    return { kind: 'text', value: String(value).toLowerCase() };
  };
  const compare = (left, right, direction) => {
    if (left.kind === 'empty' && right.kind !== 'empty') return 1;
    if (right.kind === 'empty' && left.kind !== 'empty') return -1;
    if (left.kind === 'number' && right.kind === 'number') {
      return direction === 'asc' ? left.value - right.value : right.value - left.value;
    }
    const delta = String(left.value).localeCompare(String(right.value));
    return direction === 'asc' ? delta : -delta;
  };
  const visibleBodyRows = (table) => [...table.tBodies[0].rows].filter((row) => !row.dataset.footer);
  const blockOf = (table) => table.closest('.table-block');
  const updateStatus = (table) => {
    const status = blockOf(table)?.querySelector('[data-table-status]');
    if (!status) return;
    const rows = visibleBodyRows(table);
    const shown = rows.filter((row) => !row.classList.contains('hidden-row')).length;
    status.textContent = 'Showing ' + shown + ' of ' + rows.length;
  };
  const applyFilters = (table) => {
    const block = blockOf(table);
    if (!block) return;
    const query = (block.querySelector('[data-filter-text]')?.value || '').trim().toLowerCase();
    const minShareRaw = block.querySelector('[data-filter-min-share]')?.value;
    const minShare = minShareRaw === undefined || minShareRaw === '' ? null : Number(minShareRaw);
    const highlightedOnly = block.querySelector('[data-filter-you]')?.checked === true;
    for (const row of visibleBodyRows(table)) {
      const haystack = (row.dataset.search || row.textContent || '').toLowerCase();
      const share = Number(row.dataset.churnShare || '0');
      const matchesText = query.length === 0 || haystack.includes(query);
      const matchesShare = minShare === null || Number.isNaN(minShare) || share >= minShare;
      const matchesYou = highlightedOnly === false || row.classList.contains('you');
      row.classList.toggle('hidden-row', !(matchesText && matchesShare && matchesYou));
    }
    const footer = table.tBodies[0].querySelector('tr[data-footer="1"]');
    if (footer) {
      const filtered = visibleBodyRows(table).some((row) => row.classList.contains('hidden-row'));
      footer.classList.toggle('hidden-row', filtered);
    }
    updateStatus(table);
  };
  const sortTable = (table, column, direction) => {
    const body = table.tBodies[0];
    const rows = visibleBodyRows(table);
    const footer = body.querySelector('tr[data-footer="1"]');
    rows.sort((left, right) => {
      const leftCell = left.cells[column];
      const rightCell = right.cells[column];
      return compare(
        parseSort(leftCell?.dataset.sort ?? leftCell?.textContent),
        parseSort(rightCell?.dataset.sort ?? rightCell?.textContent),
        direction
      );
    });
    for (const row of rows) body.appendChild(row);
    if (footer) body.appendChild(footer);
    for (const header of table.tHead.rows[0].cells) {
      header.classList.remove('asc', 'desc');
    }
    const active = table.tHead.rows[0].cells[column];
    if (active) active.classList.add(direction);
  };
  for (const table of document.querySelectorAll('table.interactive')) {
    updateStatus(table);
    for (const header of table.tHead.rows[0].cells) {
      if (!header.classList.contains('sortable')) continue;
      header.addEventListener('click', () => {
        const column = header.cellIndex;
        const next = header.classList.contains('asc') ? 'desc' : 'asc';
        sortTable(table, column, next);
      });
    }
    const block = blockOf(table);
    if (!block) continue;
    for (const input of block.querySelectorAll('[data-filter-text], [data-filter-min-share], [data-filter-you]')) {
      const eventName = input.type === 'checkbox' ? 'change' : 'input';
      input.addEventListener(eventName, () => applyFilters(table));
    }
  }
})();`
}

function statCard(label: string, value: string, tone: string): string {
	const className = tone.length === 0 ? 'stat' : `stat ${tone}`
	return `<article class="${className}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`
}

function toneClass(value: number): string {
	if (value > 0) return 'plus'
	if (value < 0) return 'minus'
	return ''
}

function coverPhrase(count: number, share: string): string {
	const noun = count === 1 ? 'author' : 'authors'
	const verb = count === 1 ? 'covers' : 'cover'
	return `${formatCount(count)} ${noun} ${verb} ${share}`
}

function concentrationSentence(report: ReportModel): string {
	const concentration = report.concentration
	return `Concentration: top author ${formatShare(concentration.topAuthorShare)}, top 3 ${formatShare(concentration.top3Share)}. ${coverPhrase(concentration.authorsForHalf, '50% of churn')}, ${coverPhrase(concentration.authorsForEighty, '80%')}.`
}

function humanConcentrationSentence(report: ReportModel): string {
	const concentration = report.humanConcentration
	return `top author ${formatShare(concentration.topAuthorShare)}, top 3 ${formatShare(concentration.top3Share)}. ${coverPhrase(concentration.authorsForHalf, '50% of churn')}, ${coverPhrase(concentration.authorsForEighty, '80%')}.`
}

function htmlConcentration(report: ReportModel): string {
	const overall = `<p class="note">${escapeHtml(concentrationSentence(report))}</p>`
	const same =
		report.concentration.topAuthorShare === report.humanConcentration.topAuthorShare &&
		report.concentration.top3Share === report.humanConcentration.top3Share &&
		report.concentration.authorsForHalf === report.humanConcentration.authorsForHalf &&
		report.concentration.authorsForEighty === report.humanConcentration.authorsForEighty
	if (same) return overall
	return `${overall}<p class="note">${escapeHtml(`Humans only: ${humanConcentrationSentence(report)}`)}</p>`
}

function sliceNavLabel(slice: SliceKey): string {
	switch (slice) {
		case 'all':
			return 'All files'
		case 'app':
			return 'App'
		case 'tests':
			return 'Tests'
		case 'generated':
			return 'Generated'
		default: {
			const unreachable: never = slice
			return unreachable
		}
	}
}

function meLines(report: ReportModel): string[] {
	if (report.me === undefined) return []
	if (report.me.found === false) return [`No counted changes for ${report.me.email} in this window.`]
	const me = report.me
	return [
		`${me.name} is ${me.rankAll} by absolute churn (insertions + deletions).`,
		`All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions, ${formatShare(me.churnShare)} of absolute churn.`,
		`Without tests: ${me.rankApp} and ${formatShare(me.appChurnShare)} of that churn. Tests only: ${me.rankTests} and ${formatShare(me.testChurnShare)} of that churn.`,
		`Of their absolute churn, ${formatShare(me.ownAppShare)} is application code and ${formatShare(me.ownTestShare)} is tests.`,
		`Lines: +${formatCount(me.all.insertions)} / -${formatCount(me.all.deletions)} including tests, +${formatCount(me.app.insertions)} / -${formatCount(me.app.deletions)} without tests, +${formatCount(me.tests.insertions)} / -${formatCount(me.tests.deletions)} tests only.`,
	]
}

function markdownAuthorList(rows: AuthorRow[]): string {
	if (rows.length === 0) return '_None._'
	return rows
		.map((row) => {
			const mark = row.you ? ' *' : ''
			return `${row.rank}. ${escapeMd(row.name)}${mark} — ${formatShare(row.churnShare)} churn, +${formatCount(row.insertions)} / -${formatCount(row.deletions)}`
		})
		.join('\n')
}

function markdownBuckets(rows: BucketRow[], label: string): string {
	if (rows.length === 0) return '_None._'
	return markdownTable(
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		rows.map((row) => [
			row.name,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
			formatShare(row.churnShare),
		])
	)
}

function markdownMonths(months: MonthRow[]): string {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) return '_None._'
	const note =
		visible.earlier === undefined
			? ''
			: `Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${formatSigned(visible.earlier.net)})\n\n`
	const table = markdownTable(
		['Month', 'Insertions', 'Deletions', 'Net'],
		visible.rows.map((row) => [
			row.month,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
		])
	)
	return `${note}${table}`
}

function markdownSlice(model: SliceModel): string {
	const rows = model.authors.map((author) => [
		String(author.rank),
		author.you ? `${author.name} *` : author.name,
		author.email,
		formatCount(author.commits),
		formatCount(author.insertions),
		formatCount(author.deletions),
		formatSigned(author.net),
		formatShare(author.insertShare),
		formatShare(author.churnShare),
	])
	rows.push([
		'',
		'TOTAL',
		'',
		formatCount(model.commits),
		formatCount(model.insertions),
		formatCount(model.deletions),
		formatSigned(model.net),
		formatShare(model.insertions === 0 ? 0 : 100),
		formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
	])
	return markdownTable(
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		rows
	)
}

function markdownTable(headers: string[], rows: string[][]): string {
	const head = `| ${headers.map((cell) => escapeMd(cell)).join(' | ')} |`
	const rule = `| ${headers.map(() => '---').join(' | ')} |`
	const body = rows.map((row) => `| ${row.map((cell) => escapeMd(cell)).join(' | ')} |`)
	return [head, rule, ...body].join('\n')
}

function htmlMe(report: ReportModel): string {
	const me = report.me
	if (me === undefined) return ''
	if (me.found === false) return `<p class="note">No counted changes for ${escapeHtml(me.email)} in this window.</p>`

	const allNet = me.all.insertions - me.all.deletions
	const appNet = me.app.insertions - me.app.deletions
	const testNet = me.tests.insertions - me.tests.deletions
	return `<aside class="person">
<header class="person-head"><div><h3>${escapeHtml(me.name)}</h3><p class="email">${escapeHtml(me.email)}</p></div><p class="rank-badge">${escapeHtml(me.rankAll)}</p></header>
<div class="person-slices">
${personSlice('All files', me.rankAll, me.all.insertions, me.all.deletions, allNet, me.churnShare)}
${personSlice('Without tests', me.rankApp, me.app.insertions, me.app.deletions, appNet, me.appChurnShare)}
${personSlice('Tests only', me.rankTests, me.tests.insertions, me.tests.deletions, testNet, me.testChurnShare)}
</div>
<div class="split"><div class="split-bar" role="img" aria-label="${formatShare(me.ownAppShare)} application code, ${formatShare(me.ownTestShare)} tests"><span class="app" style="width:${me.ownAppShare}%"></span><span class="tests" style="width:${me.ownTestShare}%"></span></div><p>${formatShare(me.ownAppShare)} of their churn is application code. ${formatShare(me.ownTestShare)} is tests. All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions.</p></div>
</aside>`
}

function personSlice(
	title: string,
	rank: string,
	insertions: number,
	deletions: number,
	net: number,
	churnShare: number
): string {
	return `<article><h4>${escapeHtml(title)}</h4><p class="slice-rank">${escapeHtml(rank)}</p><p class="metric"><span>Insertions</span><strong class="${toneClass(insertions)}">${escapeHtml(`+${formatCount(insertions)}`)}</strong></p><p class="metric"><span>Deletions</span><strong class="minus">${escapeHtml(`-${formatCount(deletions)}`)}</strong></p><p class="metric"><span>Net</span><strong class="${toneClass(net)}">${escapeHtml(formatSigned(net))}</strong></p><p class="metric"><span>Churn share</span><strong>${formatShare(churnShare)}</strong></p></article>`
}

type HtmlCell = {
	text: string
	sort?: string | number
	title?: string
}

type HtmlRow = {
	cells: HtmlCell[]
	you?: boolean
	footer?: boolean
	search?: string
	churnShare?: number
}

type HtmlTableOptions = {
	leftColumns: Set<number>
	filters?: 'authors' | 'search'
	searchLabel?: string
}

function htmlBuckets(rows: BucketRow[], label: string): string {
	if (rows.length === 0) return '<p>None.</p>'
	return htmlTable(
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		rows.map((row) => ({
			cells: [
				{ text: row.name, sort: row.name },
				{ text: formatCount(row.insertions), sort: row.insertions },
				{ text: formatCount(row.deletions), sort: row.deletions },
				{ text: formatSigned(row.net), sort: row.net },
				{ text: formatShare(row.churnShare), sort: row.churnShare },
			],
			search: row.name,
			churnShare: row.churnShare,
		})),
		{ leftColumns: new Set([0]), filters: 'search', searchLabel: label }
	)
}

function htmlMonths(months: MonthRow[]): string {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) return '<p>None.</p>'
	const note =
		visible.earlier === undefined
			? ''
			: `<p>Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${escapeHtml(formatSigned(visible.earlier.net))})</p>`
	return `${note}${htmlTable(
		['Month', 'Insertions', 'Deletions', 'Net'],
		visible.rows.map((row) => ({
			cells: [
				{ text: row.month, sort: row.month },
				{ text: formatCount(row.insertions), sort: row.insertions },
				{ text: formatCount(row.deletions), sort: row.deletions },
				{ text: formatSigned(row.net), sort: row.net },
			],
			search: row.month,
		})),
		{ leftColumns: new Set([0]), filters: 'search', searchLabel: 'Month' }
	)}`
}

function htmlSlice(model: SliceModel): string {
	if (model.authors.length === 0) return '<p class="empty">None.</p>'
	const rows: HtmlRow[] = model.authors.map((author) => ({
		cells: [
			{ text: String(author.rank), sort: author.rank },
			{ text: author.you ? `${author.name} *` : author.name, sort: author.name },
			{ text: author.email, sort: author.email },
			{ text: formatCount(author.commits), sort: author.commits },
			{ text: formatCount(author.insertions), sort: author.insertions },
			{ text: formatCount(author.deletions), sort: author.deletions },
			{ text: formatSigned(author.net), sort: author.net },
			{ text: formatShare(author.insertShare), sort: author.insertShare },
			{ text: formatShare(author.churnShare), sort: author.churnShare },
		],
		you: author.you === true,
		search: `${author.name} ${author.email}`,
		churnShare: author.churnShare,
	}))
	rows.push({
		cells: [
			{ text: '', sort: '' },
			{ text: 'TOTAL', sort: 'TOTAL' },
			{ text: '', sort: '' },
			{ text: formatCount(model.commits), sort: model.commits },
			{ text: formatCount(model.insertions), sort: model.insertions },
			{ text: formatCount(model.deletions), sort: model.deletions },
			{ text: formatSigned(model.net), sort: model.net },
			{ text: formatShare(model.insertions === 0 ? 0 : 100), sort: model.insertions === 0 ? 0 : 100 },
			{
				text: formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
				sort: model.insertions + model.deletions === 0 ? 0 : 100,
			},
		],
		footer: true,
	})
	return htmlTable(
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		rows,
		{ leftColumns: new Set([1, 2]), filters: 'authors' }
	)
}

function htmlTable(headers: string[], rows: HtmlRow[], options: HtmlTableOptions): string {
	if (rows.some((row) => row.footer !== true) === false) return '<p class="empty">None.</p>'
	const head = headers
		.map((cell, index) => {
			const className = htmlHeaderClass(index, options.leftColumns)
			return `<th${className} data-column="${index}">${escapeHtml(cell)}<span class="arrow" aria-hidden="true"></span></th>`
		})
		.join('')
	const body = rows
		.map((row) => {
			const classes: string[] = []
			if (row.you === true) classes.push('you')
			const attrs: string[] = []
			if (classes.length > 0) attrs.push(`class="${classes.join(' ')}"`)
			if (row.footer === true) attrs.push('data-footer="1"')
			if (row.search !== undefined) attrs.push(`data-search="${escapeHtml(row.search)}"`)
			if (row.churnShare !== undefined) attrs.push(`data-churn-share="${row.churnShare}"`)
			const cells = row.cells
				.map((cell, index) => {
					const sort = cell.sort === undefined ? '' : ` data-sort="${escapeHtml(String(cell.sort))}"`
					const title = cell.title === undefined ? '' : ` title="${escapeHtml(cell.title)}"`
					return `<td${htmlCellClass(cell.text, index, options.leftColumns)}${sort}${title}>${escapeHtml(cell.text)}</td>`
				})
				.join('')
			return `<tr${attrs.length === 0 ? '' : ` ${attrs.join(' ')}`}>${cells}</tr>`
		})
		.join('')
	const tools = htmlTableTools(options, rows)
	return `<div class="table-block">${tools}<div class="table-scroll"><table class="interactive"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></div>`
}

function htmlTableTools(options: HtmlTableOptions, rows: HtmlRow[]): string {
	if (options.filters === undefined) return ''
	const count = rows.filter((row) => row.footer !== true).length
	const hasYou = rows.some((row) => row.you === true)
	const searchLabel = options.searchLabel ?? 'Search'
	const authorFilters =
		options.filters === 'authors'
			? `<label>Min churn %<input type="number" min="0" max="100" step="0.1" data-filter-min-share placeholder="0"></label>${hasYou ? '<label class="check"><input type="checkbox" data-filter-you> Highlighted only</label>' : ''}`
			: ''
	return `<div class="table-tools"><label>${escapeHtml(searchLabel)}<input type="search" data-filter-text placeholder="Type to filter"></label>${authorFilters}<p class="status" data-table-status>Showing ${formatCount(count)} of ${formatCount(count)}</p></div>`
}

function htmlHeaderClass(index: number, leftColumns: Set<number>): string {
	const classes = ['sortable']
	if (leftColumns.has(index)) classes.push('name')
	return ` class="${classes.join(' ')}"`
}

function htmlCellClass(cell: string, index: number, leftColumns: Set<number>): string {
	const classes: string[] = []
	if (leftColumns.has(index)) classes.push('name')
	if (cell.startsWith('+')) classes.push('plus')
	else if (cell.startsWith('-')) classes.push('minus')
	if (classes.length === 0) return ''
	return ` class="${classes.join(' ')}"`
}

function visibleMonths(months: MonthRow[]): {
	earlier: { count: number; insertions: number; deletions: number; net: number } | undefined
	rows: MonthRow[]
} {
	if (months.length <= 18) return { earlier: undefined, rows: months }
	const older = months.slice(0, -12)
	let insertions = 0
	let deletions = 0
	for (const row of older) {
		insertions += row.insertions
		deletions += row.deletions
	}
	return {
		earlier: { count: older.length, insertions, deletions, net: insertions - deletions },
		rows: months.slice(-12),
	}
}

function escapeMd(value: string): string {
	return value.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function escapeHtml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function formatCount(value: number): string {
	return value.toLocaleString('en-US')
}

function printReport(report: ReportModel): void {
	const sinceLabel = report.since ?? 'first commit'
	writeLine(`Repo: ${report.repo}`)
	writeLine(`Path: ${report.root}`)
	writeLine(`Window: ${sinceLabel} through ${report.until} (author date)`)
	writeLine(`Files: ${fileModeLabel(report.fileMode)}`)
	writeLine('Merges excluded. Binary paths skipped. Grouped by email. .mailmap applied.')
	writeLine('')
	writeLine(
		`Commits: ${report.commits.toLocaleString('en-US')}. Authors: ${report.authorCount.toLocaleString('en-US')}.`
	)
	writeLine(
		`Lines: +${report.insertions.toLocaleString('en-US')} / -${report.deletions.toLocaleString('en-US')} (net ${formatSigned(report.net)}).`
	)
	writeLine(`Tests are ${formatShare(report.testChurnShare)} of absolute churn.`)
	writeLine(`Bots and generated paths are ${formatShare(report.generatedChurnShare)} of absolute churn.`)
	writeLine(concentrationSentence(report))
	writeLine(`Humans only: ${humanConcentrationSentence(report)}`)
	printPrevious(report)
	printHot('Hot files', report.hotFiles)
	printHot('Hot modules', report.hotModules)
	printTeams(report)
	if (report.missingRepos.length > 0) {
		writeLine('')
		writeLine(`Not cloned: ${report.missingRepos.join(', ')}`)
	}

	if (report.me !== undefined) {
		writeLine('')
		printMe(report.me)
	}

	for (const slice of SLICE_KEYS) {
		writeLine('')
		writeLine(`Top 5 ${SLICE_TITLES[slice].toLowerCase()}`)
		printTop(report.topAuthors[slice])
	}

	writeLine('')
	writeLine('Directories')
	printBuckets(report.directories, 'Directory')
	writeLine('')
	writeLine('Languages')
	printBuckets(report.languages, 'Extension')
	writeLine('')
	writeLine('Months')
	printMonths(report.months)
	writeLine('')

	for (const slice of SLICE_KEYS) {
		printSliceTable(slice, report.slices[slice])
		writeLine('')
	}
}

function printMe(me: MeModel): void {
	if (me.found === false) {
		writeLine(`No counted changes for ${me.email} in this window.`)
		return
	}
	writeLine(`${me.name} is ${me.rankAll} by absolute churn (insertions + deletions).`)
	writeLine(
		`All files: ${formatShare(me.insertShare)} of insertions, ${formatShare(me.deletionShare)} of deletions, ${formatShare(me.churnShare)} of absolute churn.`
	)
	writeLine(
		`Without tests: ${me.rankApp} and ${formatShare(me.appChurnShare)} of that churn. Tests only: ${me.rankTests} and ${formatShare(me.testChurnShare)} of that churn.`
	)
	writeLine(
		`Of their absolute churn, ${formatShare(me.ownAppShare)} is application code and ${formatShare(me.ownTestShare)} is tests.`
	)
	writeLine(
		`Lines: +${me.all.insertions.toLocaleString('en-US')} / -${me.all.deletions.toLocaleString('en-US')} including tests, +${me.app.insertions.toLocaleString('en-US')} / -${me.app.deletions.toLocaleString('en-US')} without tests, +${me.tests.insertions.toLocaleString('en-US')} / -${me.tests.deletions.toLocaleString('en-US')} tests only.`
	)
}

function printTop(rows: AuthorRow[]): void {
	if (rows.length === 0) {
		writeLine('  (none)')
		return
	}
	for (const row of rows) {
		const mark = row.you ? ' *' : ''
		writeLine(
			`  ${row.rank}. ${row.name}${mark} — ${formatShare(row.churnShare)} churn, +${row.insertions.toLocaleString('en-US')} / -${row.deletions.toLocaleString('en-US')}`
		)
	}
}

function printBuckets(rows: BucketRow[], label: string): void {
	if (rows.length === 0) {
		writeLine('  (none)')
		return
	}
	const table = [
		[label, 'Insertions', 'Deletions', 'Net', 'Churn share'],
		...rows.map((row) => [
			row.name,
			row.insertions.toLocaleString('en-US'),
			row.deletions.toLocaleString('en-US'),
			formatSigned(row.net),
			formatShare(row.churnShare),
		]),
	]
	writeTable(table, new Set([0]))
}

function printMonths(months: MonthRow[]): void {
	const visible = visibleMonths(months)
	if (visible.rows.length === 0) {
		writeLine('  (none)')
		return
	}
	if (visible.earlier !== undefined) {
		writeLine(
			`Earlier (${formatCount(visible.earlier.count)} months): +${formatCount(visible.earlier.insertions)} / -${formatCount(visible.earlier.deletions)} (net ${formatSigned(visible.earlier.net)})`
		)
	}
	const table = [
		['Month', 'Insertions', 'Deletions', 'Net'],
		...visible.rows.map((row) => [
			row.month,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
		]),
	]
	writeTable(table, new Set([0]))
}

function printSliceTable(slice: SliceKey, model: SliceModel): void {
	writeLine(SLICE_TITLES[slice])
	const table = [
		['#', 'Author', 'Email', 'Commits', 'Insertions', 'Deletions', 'Net', 'Insert share', 'Churn share'],
		...model.authors.map((author) => [
			String(author.rank),
			author.you ? `${author.name} *` : author.name,
			author.email,
			author.commits.toLocaleString('en-US'),
			author.insertions.toLocaleString('en-US'),
			author.deletions.toLocaleString('en-US'),
			formatSigned(author.net),
			formatShare(author.insertShare),
			formatShare(author.churnShare),
		]),
		[
			'',
			'TOTAL',
			'',
			model.commits.toLocaleString('en-US'),
			model.insertions.toLocaleString('en-US'),
			model.deletions.toLocaleString('en-US'),
			formatSigned(model.net),
			formatShare(model.insertions === 0 ? 0 : 100),
			formatShare(model.insertions + model.deletions === 0 ? 0 : 100),
		],
	]
	writeTable(table, new Set([1, 2]))
}

function fileModeLabel(fileMode: FileMode): string {
	if (fileMode === 'all') return 'all text files, including lockfiles and build output'
	if (fileMode === 'code') return 'common source extensions, excluding lockfiles and build output'
	return 'text files, excluding lockfiles and build output'
}

function ranked(authorList: AuthorStats[], slice: SliceKey): AuthorStats[] {
	return authorList
		.filter((author) => absoluteChurn(author[slice]) > 0)
		.sort((left, right) => {
			const delta = absoluteChurn(right[slice]) - absoluteChurn(left[slice])
			if (delta !== 0) return delta
			return left.email.localeCompare(right.email)
		})
}

function rankOf(authorList: AuthorStats[], slice: SliceKey, email: string): number {
	const index = ranked(authorList, slice).findIndex((author) => author.email === email)
	return index === -1 ? 0 : index + 1
}

function rankLabel(authorList: AuthorStats[], slice: SliceKey, email: string): string {
	const rank = rankOf(authorList, slice, email)
	const total = ranked(authorList, slice).length
	if (rank === 0) return 'unranked'
	return `#${rank} of ${total}`
}

function sumSlice(authorList: AuthorStats[], slice: SliceKey): LineStats {
	const total = emptyStats()
	for (const author of authorList) {
		const stats = author[slice]
		total.insertions += stats.insertions
		total.deletions += stats.deletions
		for (const hash of stats.commits) total.commits.add(hash)
	}
	return total
}

function absoluteChurn(stats: LineStats): number {
	return stats.insertions + stats.deletions
}

function displayName(author: AuthorStats): string {
	let best = author.email
	let bestCount = -1
	for (const [name, count] of author.nameCounts) {
		if (count > bestCount || (count === bestCount && name.localeCompare(best) < 0)) {
			best = name
			bestCount = count
		}
	}
	return best
}

function percentNumber(part: number, whole: number): number {
	if (whole === 0) return 0
	return Math.round((part / whole) * 1000) / 10
}

function formatShare(value: number): string {
	return `${value.toFixed(1)}%`
}

function formatSigned(value: number): string {
	const formatted = Math.abs(value).toLocaleString('en-US')
	if (value > 0) return `+${formatted}`
	if (value < 0) return `-${formatted}`
	return '0'
}

function monthKey(time: number): string {
	const date = new Date(time)
	const year = date.getFullYear()
	const month = String(date.getMonth() + 1).padStart(2, '0')
	return `${year}-${month}`
}

function formatYmd(date: Date): string {
	const year = date.getFullYear()
	const month = String(date.getMonth() + 1).padStart(2, '0')
	const day = String(date.getDate()).padStart(2, '0')
	return `${year}-${month}-${day}`
}

function formatUtcYmd(date: Date): string {
	const year = date.getUTCFullYear()
	const month = String(date.getUTCMonth() + 1).padStart(2, '0')
	const day = String(date.getUTCDate()).padStart(2, '0')
	return `${year}-${month}-${day}`
}

function formatInstant(time: number): string {
	const date = new Date(time)
	const hours = String(date.getHours()).padStart(2, '0')
	const minutes = String(date.getMinutes()).padStart(2, '0')
	return `${formatYmd(date)} ${hours}:${minutes}`
}

function baseName(filePath: string): string {
	const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
	if (slash === -1) return filePath
	return filePath.slice(slash + 1)
}

function writeTable(rows: string[][], leftColumns: Set<number>): void {
	const widths =
		rows[0]?.map((_cell, column) => {
			let width = 0
			for (const row of rows) width = Math.max(width, row[column]?.length ?? 0)
			return width
		}) ?? []

	for (const row of rows) {
		const line = row
			.map((cell, column) => pad(cell, widths[column] ?? 0, leftColumns.has(column) ? 'left' : 'right'))
			.join('  ')
		writeLine(line)
	}
}

function pad(value: string, width: number, align: 'left' | 'right'): string {
	if (value.length >= width) return value
	const gap = ' '.repeat(width - value.length)
	return align === 'left' ? `${value}${gap}` : `${gap}${value}`
}

function writeLine(text = ''): void {
	if (captureReport) {
		reportLines.push(text)
		return
	}
	process.stdout.write(`${text}\n`)
}

function previousBounds(
	since: string | undefined,
	sinceMs: number | undefined,
	untilMs: number
): { from: number; to: number } | undefined {
	if (since === undefined || sinceMs === undefined) return undefined
	const length = untilMs - sinceMs
	if (length <= 0) return undefined
	const to = sinceMs - 1
	return { from: to - length, to }
}

function addPath(
	buckets: Map<string, PathBucket>,
	key: string,
	rootPath: string,
	relativePath: string,
	current: CommitCursor,
	insertions: number,
	deletions: number
): void {
	const existing = buckets.get(key)
	const bucket = existing ?? {
		insertions: 0,
		deletions: 0,
		root: rootPath,
		relativePath,
		authors: new Map<string, PathAuthor>(),
	}
	if (existing === undefined) buckets.set(key, bucket)
	bucket.insertions += insertions
	bucket.deletions += deletions
	const author = bucket.authors.get(current.email) ?? {
		email: current.email,
		name: current.name,
		insertions: 0,
		deletions: 0,
	}
	author.insertions += insertions
	author.deletions += deletions
	author.name = current.name
	bucket.authors.set(current.email, author)
}

function moduleOf(filePath: string): string {
	const parts = filePath.split('/')
	if (parts.length <= 1) return '(root)'
	if (parts.length === 2) return parts[0] ?? '(root)'
	return `${parts[0]}/${parts[1]}`
}

function motionOf(insertions: number, deletions: number): Motion {
	const churn = insertions + deletions
	if (churn === 0) return 'thrash'
	const net = insertions - deletions
	if (Math.abs(net) / churn <= 0.2) return 'thrash'
	if (net > 0) return 'growth'
	return 'shrink'
}

function ownersToCover(bucket: PathBucket): number {
	const total = bucket.insertions + bucket.deletions
	if (total === 0) return 0
	const authors = [...bucket.authors.values()].sort(
		(left, right) => right.insertions + right.deletions - (left.insertions + left.deletions)
	)
	let covered = 0
	let count = 0
	for (const author of authors) {
		covered += author.insertions + author.deletions
		count += 1
		if (covered / total >= 0.8) return count
	}
	return count
}

function topPathAuthor(bucket: PathBucket): PathAuthor | undefined {
	let best: PathAuthor | undefined
	for (const author of bucket.authors.values()) {
		if (best === undefined) {
			best = author
			continue
		}
		const authorChurn = author.insertions + author.deletions
		const bestChurn = best.insertions + best.deletions
		if (authorChurn > bestChurn) best = author
	}
	return best
}

function hotRows(buckets: Map<string, PathBucket>, totalChurn: number, blame: boolean): HotPathRow[] {
	return pathRows(buckets, totalChurn, blame, blame ? 15 : 12)
}

function pathRows(
	buckets: Map<string, PathBucket>,
	totalChurn: number,
	blame: boolean,
	limit: number
): HotPathRow[] {
	const rankedBuckets = [...buckets.entries()].sort(
		(left, right) => right[1].insertions + right[1].deletions - (left[1].insertions + left[1].deletions)
	)
	const rows: HotPathRow[] = []
	for (const [name, bucket] of rankedBuckets.slice(0, limit)) {
		const churn = bucket.insertions + bucket.deletions
		if (churn === 0) continue
		const recent = topPathAuthor(bucket)
		rows.push({
			name,
			insertions: bucket.insertions,
			deletions: bucket.deletions,
			net: bucket.insertions - bucket.deletions,
			churnShare: percentNumber(churn, totalChurn),
			motion: motionOf(bucket.insertions, bucket.deletions),
			authorsForEighty: ownersToCover(bucket),
			recentName: recent?.name ?? '(none)',
			recentEmail: recent?.email ?? '',
			survivingOwner: blame ? survivingOwner(bucket) : null,
		})
	}
	return rows
}

function survivingOwner(bucket: PathBucket): string | null {
	if (existsSync(join(bucket.root, bucket.relativePath)) === false) return null
	const result = spawnSync(
		'git',
		['-C', bucket.root, 'blame', '-w', '--line-porcelain', '--', bucket.relativePath],
		{ encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 20000 }
	)
	if (result.status !== 0 || result.stdout.length === 0) return null
	const counts = new Map<string, { name: string; lines: number }>()
	let name = ''
	let email = ''
	for (const line of result.stdout.split('\n')) {
		if (line.startsWith('author ')) name = line.slice('author '.length)
		else if (line.startsWith('author-mail ')) email = line.slice('author-mail '.length).replaceAll(/[<>]/g, '').toLowerCase()
		else if (line.startsWith('\t')) {
			const key = email || '(none)'
			const existing = counts.get(key)
			if (existing === undefined) counts.set(key, { name: name || key, lines: 1 })
			else existing.lines += 1
		}
	}
	let best: { label: string; lines: number } | undefined
	for (const [mail, row] of counts) {
		if (best === undefined || row.lines > best.lines) best = { label: `${row.name} <${mail}>`, lines: row.lines }
	}
	return best?.label ?? null
}

function isBotEmail(email: string, extra: Set<string>): boolean {
	if (extra.has(email)) return true
	if (email.includes('[bot]')) return true
	const local = email.split('@')[0] ?? ''
	return local === 'dependabot' || local === 'renovate' || local === 'github-actions'
}

function isGeneratedPath(filePath: string, patterns: string[]): boolean {
	const lower = filePath.toLowerCase()
	const defaults = ['/generated/', '/__generated__/', '.generated.', '.gen.']
	for (const pattern of [...defaults, ...patterns]) {
		if (pattern.startsWith('*.')) {
			if (lower.endsWith(pattern.slice(1).toLowerCase())) return true
			continue
		}
		if (lower.includes(pattern.toLowerCase())) return true
	}
	return false
}

function emptyConfig(): RepoConfig {
	return { teams: new Map(), bots: new Set(), generated: [] }
}

function loadConfig(rootPath: string): RepoConfig {
	const config = emptyConfig()
	const fullPath = join(rootPath, 'git-author-churn.json')
	if (existsSync(fullPath)) applyConfigJson(config, readJson(fullPath))
	const teamsPath = join(rootPath, 'git-author-churn.teams.json')
	if (existsSync(teamsPath) && config.teams.size === 0) {
		const parsed = readJson(teamsPath)
		if (isRecord(parsed)) config.teams = teamMap(parsed)
	}
	if (config.teams.size === 0) config.teams = codeownersTeams(rootPath)
	return config
}

function mergeConfigs(roots: string[]): RepoConfig {
	const config = emptyConfig()
	for (const rootPath of roots) {
		const next = loadConfig(rootPath)
		for (const [name, emails] of next.teams) {
			const existing = config.teams.get(name) ?? []
			config.teams.set(name, [...new Set([...existing, ...emails])])
		}
		for (const bot of next.bots) config.bots.add(bot)
		config.generated.push(...next.generated)
	}
	return config
}

function readJson(filePath: string): unknown {
	try {
		return JSON.parse(readFileSync(filePath, 'utf8'))
	} catch {
		process.stderr.write(`Could not read ${filePath}\n`)
		return undefined
	}
}

function applyConfigJson(config: RepoConfig, parsed: unknown): void {
	if (!isRecord(parsed)) return
	const teams = parsed.teams
	if (isRecord(teams)) config.teams = teamMap(teams)
	else if (teams === undefined) config.teams = teamMap(parsed)
	const bots = parsed.bots
	if (Array.isArray(bots)) {
		for (const bot of bots) {
			if (typeof bot === 'string') config.bots.add(bot.toLowerCase())
		}
	}
	const generated = parsed.generated
	if (Array.isArray(generated)) {
		for (const pattern of generated) {
			if (typeof pattern === 'string') config.generated.push(pattern)
		}
	}
}

function teamMap(record: Record<string, unknown>): Map<string, string[]> {
	const teams = new Map<string, string[]>()
	for (const [name, value] of Object.entries(record)) {
		if (name === 'teams' || name === 'bots' || name === 'generated') continue
		if (!Array.isArray(value)) continue
		const emails = value.filter((email): email is string => typeof email === 'string').map((email) => email.toLowerCase())
		if (emails.length > 0) teams.set(name, emails)
	}
	return teams
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && Array.isArray(value) === false
}

function codeownersTeams(rootPath: string): Map<string, string[]> {
	const teams = new Map<string, string[]>()
	for (const relative of ['CODEOWNERS', '.github/CODEOWNERS']) {
		const filePath = join(rootPath, relative)
		if (existsSync(filePath) === false) continue
		const text = readFileSync(filePath, 'utf8')
		for (const line of text.split('\n')) {
			const trimmed = line.trim()
			if (trimmed.length === 0 || trimmed.startsWith('#')) continue
			for (const token of trimmed.split(/\s+/).slice(1)) {
				const email = token.replace(/^<|>$/g, '').toLowerCase()
				if (email.includes('@') === false || email.includes('.') === false) continue
				if (email.startsWith('@')) continue
				teams.set(email, [email])
			}
		}
	}
	return teams
}

function teamRows(
	authorList: AuthorStats[],
	teams: Map<string, string[]>,
	bots: Set<string>,
	totalChurn: number
): TeamRow[] {
	if (teams.size === 0) return []
	const emailToTeam = new Map<string, string>()
	for (const [team, emails] of teams) {
		for (const email of emails) emailToTeam.set(email, team)
	}
	const sliceTotals = {} as Record<SliceKey, number>
	for (const slice of SLICE_KEYS) sliceTotals[slice] = absoluteChurn(sumSlice(authorList, slice))
	const buckets = new Map<string, { emails: Set<string>; commits: Set<string>; slices: Record<SliceKey, LineStats> }>()
	for (const author of authorList) {
		const team = emailToTeam.get(author.email) ?? (isBotEmail(author.email, bots) ? '(bots)' : '(unassigned)')
		const existing = buckets.get(team) ?? { emails: new Set<string>(), commits: new Set<string>(), slices: emptySliceStats() }
		if (buckets.has(team) === false) buckets.set(team, existing)
		existing.emails.add(author.email)
		for (const slice of SLICE_KEYS) mergeStats(existing.slices[slice], author[slice])
	}
	const rows: TeamRow[] = []
	for (const [name, bucket] of buckets) {
		const churn = absoluteChurn(bucket.slices.all)
		if (churn === 0) continue
		const shares = {} as Record<SliceKey, number>
		for (const slice of SLICE_KEYS) shares[slice] = percentNumber(absoluteChurn(bucket.slices[slice]), sliceTotals[slice])
		rows.push({
			name,
			authors: bucket.emails.size,
			commits: bucket.slices.all.commits.size,
			insertions: bucket.slices.all.insertions,
			deletions: bucket.slices.all.deletions,
			net: bucket.slices.all.insertions - bucket.slices.all.deletions,
			churnShare: percentNumber(churn, totalChurn),
			slices: shares,
		})
	}
	rows.sort((left, right) => right.insertions + right.deletions - (left.insertions + left.deletions))
	return rows
}

function emptySliceStats(): Record<SliceKey, LineStats> {
	return { all: emptyStats(), app: emptyStats(), tests: emptyStats(), generated: emptyStats() }
}

function previousModel(collected: Collected, bots: Set<string>): PreviousModel | null {
	if (collected.previousSince === null || collected.previousUntil === null) return null
	const currentChurn = absoluteChurn(sumSlice(collected.authors, 'all'))
	const previousChurn = absoluteChurn(sumSlice(collected.previousAuthors, 'all'))
	const currentRanked = ranked(collected.authors, 'all')
	const previousRanked = ranked(collected.previousAuthors, 'all')
	const previousRank = new Map(previousRanked.map((author, index) => [author.email, index + 1]))
	const previousShare = new Map(
		previousRanked.map((author) => [author.email, percentNumber(absoluteChurn(author.all), previousChurn)])
	)
	const authors: ShareChange[] = currentRanked.slice(0, 10).map((author, index) => {
		const share = percentNumber(absoluteChurn(author.all), currentChurn)
		const before = previousShare.get(author.email) ?? 0
		return {
			name: displayName(author),
			email: author.email,
			rank: index + 1,
			previousRank: previousRank.get(author.email) ?? null,
			churnShare: share,
			previousChurnShare: before,
			delta: roundTenth(share - before),
		}
	})
	const seen = new Set(authors.map((author) => author.email))
	for (const [index, author] of previousRanked.slice(0, 10).entries()) {
		if (seen.has(author.email)) continue
		const before = previousShare.get(author.email) ?? 0
		authors.push({
			name: displayName(author),
			email: author.email,
			rank: null,
			previousRank: index + 1,
			churnShare: 0,
			previousChurnShare: before,
			delta: roundTenth(0 - before),
		})
	}
	const humans = collected.authors.filter((author) => isBotEmail(author.email, bots) === false)
	const previousHumans = collected.previousAuthors.filter((author) => isBotEmail(author.email, bots) === false)
	const topNow = topShare(humans, 1, absoluteChurn(sumSlice(humans, 'all')))
	const topBefore = topShare(previousHumans, 1, absoluteChurn(sumSlice(previousHumans, 'all')))
	const slices = {} as PreviousModel['slices']
	for (const slice of SLICE_KEYS) {
		const nowShare = percentNumber(absoluteChurn(sumSlice(collected.authors, slice)), currentChurn)
		const beforeShare = percentNumber(absoluteChurn(sumSlice(collected.previousAuthors, slice)), previousChurn)
		const now = topSliceShare(collected.authors, slice)
		const before = topSliceShare(collected.previousAuthors, slice)
		slices[slice] = {
			churnShare: nowShare,
			previousChurnShare: beforeShare,
			shareDelta: roundTenth(nowShare - beforeShare),
			topAuthorShare: now,
			previousTopAuthorShare: before,
			delta: roundTenth(now - before),
		}
	}
	return {
		since: collected.previousSince,
		until: collected.previousUntil,
		topAuthorShare: topBefore,
		topAuthorShareDelta: roundTenth(topNow - topBefore),
		authors,
		directories: directoryChanges(collected, currentChurn, previousChurn),
		slices,
	}
}

function directoryChanges(
	collected: Collected,
	currentChurn: number,
	previousChurn: number
): PreviousModel['directories'] {
	const current = bucketRows(collected.directories, currentChurn).slice(0, 8)
	const previousRows = bucketRows(collected.previousDirectories, previousChurn)
	const previous = new Map(previousRows.map((row) => [row.name, row.churnShare]))
	const previousRank = new Map(previousRows.map((row, index) => [row.name, index + 1]))
	const rows = current.map((row, index) => {
		const before = previous.get(row.name) ?? 0
		return {
			name: row.name,
			rank: index + 1,
			previousRank: previousRank.get(row.name) ?? null,
			churnShare: row.churnShare,
			previousChurnShare: before,
			delta: roundTenth(row.churnShare - before),
		}
	})
	const seen = new Set(rows.map((row) => row.name))
	for (const [index, row] of previousRows.slice(0, 8).entries()) {
		if (seen.has(row.name)) continue
		rows.push({
			name: row.name,
			rank: null,
			previousRank: index + 1,
			churnShare: 0,
			previousChurnShare: row.churnShare,
			delta: roundTenth(0 - row.churnShare),
		})
	}
	return rows
}

function roundTenth(value: number): number {
	return Math.round(value * 10) / 10
}

function mergeCollected(parts: Collected[]): Collected {
	const first = parts[0]
	if (first === undefined) {
		process.stderr.write('No git repositories to report.\n')
		process.exit(1)
	}
	const merged = first
	for (const part of parts.slice(1)) {
		merged.authors = mergeAuthors(merged.authors, part.authors)
		merged.previousAuthors = mergeAuthors(merged.previousAuthors, part.previousAuthors)
		mergeBuckets(merged.directories, part.directories)
		mergeBuckets(merged.previousDirectories, part.previousDirectories)
		mergeBuckets(merged.languages, part.languages)
		mergeBuckets(merged.months, part.months)
		mergePaths(merged.files, part.files)
		mergePaths(merged.modules, part.modules)
	}
	return merged
}

function mergeAuthors(left: AuthorStats[], right: AuthorStats[]): AuthorStats[] {
	const byEmail = new Map(left.map((author) => [author.email, author]))
	for (const author of right) {
		const existing = byEmail.get(author.email)
		if (existing === undefined) {
			byEmail.set(author.email, author)
			continue
		}
		for (const slice of SLICE_KEYS) mergeStats(existing[slice], author[slice])
		for (const [name, count] of author.nameCounts) {
			existing.nameCounts.set(name, (existing.nameCounts.get(name) ?? 0) + count)
		}
	}
	return [...byEmail.values()]
}

function mergeStats(into: LineStats, from: LineStats): void {
	for (const hash of from.commits) into.commits.add(hash)
	into.insertions += from.insertions
	into.deletions += from.deletions
}

function mergeBuckets(into: Map<string, ChurnBucket>, from: Map<string, ChurnBucket>): void {
	for (const [key, bucket] of from) addBucket(into, key, bucket.insertions, bucket.deletions)
}

function mergePaths(into: Map<string, PathBucket>, from: Map<string, PathBucket>): void {
	for (const [key, bucket] of from) {
		const existing = into.get(key)
		if (existing === undefined) {
			into.set(key, bucket)
			continue
		}
		existing.insertions += bucket.insertions
		existing.deletions += bucket.deletions
		for (const [email, author] of bucket.authors) {
			const prior = existing.authors.get(email)
			if (prior === undefined) existing.authors.set(email, author)
			else {
				prior.insertions += author.insertions
				prior.deletions += author.deletions
			}
		}
	}
}

function resolveRoots(reportOptions: Options): { present: string[]; missing: string[] } {
	if (reportOptions.githubOrg !== undefined) {
		const base = reportOptions.repos ?? process.cwd()
		const present: string[] = []
		const missing: string[] = []
		for (const name of githubRepoNames(reportOptions.githubOrg)) {
			const dir = join(base, name)
			if (existsSync(join(dir, '.git'))) present.push(dir)
			else missing.push(name)
		}
		return { present, missing }
	}
	if (reportOptions.repos !== undefined) {
		const present = readdirSync(reportOptions.repos, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && existsSync(join(reportOptions.repos ?? '', entry.name, '.git')))
			.map((entry) => join(reportOptions.repos ?? '', entry.name))
		return { present, missing: [] }
	}
	return { present: [repoRoot()], missing: [] }
}

function githubRepoNames(org: string): string[] {
	const result = spawnSync('gh', ['repo', 'list', org, '--limit', '200', '--json', 'name'], { encoding: 'utf8' })
	if (result.status !== 0) {
		process.stderr.write(result.stderr || `Could not list repositories for ${org}\n`)
		process.exit(1)
	}
	const parsed: unknown = JSON.parse(result.stdout)
	if (!Array.isArray(parsed)) return []
	const names: string[] = []
	for (const row of parsed) {
		if (isRecord(row) && typeof row.name === 'string') names.push(row.name)
	}
	return names
}

function protectedFindings(collected: Collected, prefixes: string[], totalChurn: number): HotPathRow[] {
	if (prefixes.length === 0) return []
	const matched = new Map<string, PathBucket>()
	for (const buckets of [collected.files, collected.modules]) {
		for (const [name, bucket] of buckets) {
			if (prefixes.some((prefix) => pathMatches(name, prefix))) matched.set(name, bucket)
		}
	}
	return pathRows(matched, totalChurn, false, matched.size)
}

function pathMatches(name: string, prefix: string): boolean {
	return name === prefix || name.startsWith(`${prefix}/`)
}

function baselineFailures(report: ReportModel, reportOptions: Options): string[] {
	if (reportOptions.baseline === undefined) return []
	let baseline: Partial<ReportModel>
	try {
		const parsed: unknown = JSON.parse(readFileSync(reportOptions.baseline, 'utf8'))
		if (!isRecord(parsed)) throw new Error('baseline is not an object')
		baseline = parsed as Partial<ReportModel>
	} catch {
		process.stderr.write(`Could not read baseline ${reportOptions.baseline}\n`)
		process.exit(1)
	}
	const reasons: string[] = []
	const baselineHuman = baseline.humanConcentration?.topAuthorShare
	const previousShare = typeof baselineHuman === 'number' ? baselineHuman : baseline.concentration?.topAuthorShare
	const currentShare = typeof baselineHuman === 'number' ? report.humanConcentration.topAuthorShare : report.concentration.topAuthorShare
	if (typeof previousShare === 'number' && currentShare > previousShare) {
		reasons.push(`Top author share rose from ${formatShare(previousShare)} to ${formatShare(currentShare)}.`)
	}
	const before = new Map((baseline.hotFiles ?? []).map((row) => [row.name, row.authorsForEighty]))
	for (const row of report.hotFiles) {
		const prior = before.get(row.name)
		if (prior !== undefined && prior > 1 && row.authorsForEighty === 1) reasons.push(`${row.name} became a single owner.`)
	}
	for (const row of report.protectedFindings) {
		if (row.authorsForEighty === 1) reasons.push(`Protected path ${row.name} is a single owner.`)
	}
	return reasons
}

function pullRequestNote(reportOptions: Options, rootPath: string, collected: Collected, prefix: string): string {
	const base = reportOptions.base ?? defaultBase(rootPath)
	const diff = spawnSync('git', ['-C', rootPath, 'diff', '--numstat', `${base}...HEAD`], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	})
	if (diff.status !== 0) return `Could not diff ${base}...HEAD.\n`
	let insertions = 0
	let deletions = 0
	const lines: string[] = []
	let singleOwner = false
	for (const line of diff.stdout.split('\n')) {
		if (line.length === 0) continue
		const [addedRaw, deletedRaw, ...pathParts] = line.split('\t')
		if (addedRaw === undefined || deletedRaw === undefined || addedRaw === '-' || deletedRaw === '-') continue
		const added = Number(addedRaw)
		const removed = Number(deletedRaw)
		if (!Number.isInteger(added) || !Number.isInteger(removed)) continue
		const filePath = normalizeGitPath(pathParts.join('\t'))
		insertions += added
		deletions += removed
		const fileBucket = collected.files.get(`${prefix}${filePath}`)
		const moduleBucket = collected.modules.get(`${prefix}${moduleOf(filePath)}`)
		const owners = fileBucket === undefined ? 0 : ownersToCover(fileBucket)
		if ((moduleBucket !== undefined && ownersToCover(moduleBucket) === 1) || owners === 1) singleOwner = true
		const recent = fileBucket === undefined ? [] : [...fileBucket.authors.values()]
			.sort((left, right) => right.insertions + right.deletions - (left.insertions + left.deletions))
			.slice(0, 3)
			.map((author) => author.name)
		lines.push(
			`- ${filePath}: ${motionOf(added, removed)}, recent ${recent.join(', ') || 'none'}, owners to 80% ${owners}`
		)
	}
	const churn = insertions + deletions
	const header = singleOwner
		? 'This diff touches a single-owner path.'
		: 'No touched path in this window is a single owner.'
	return [`Diff against ${base}: +${formatCount(insertions)} / -${formatCount(deletions)} (churn ${formatCount(churn)}).`, header, ...lines.slice(0, 30), ''].join('\n')
}

function defaultBase(rootPath: string): string {
	for (const ref of ['origin/HEAD', 'main', 'master']) {
		const result = spawnSync('git', ['-C', rootPath, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' })
		if (result.status === 0) return ref
	}
	return 'HEAD'
}

function postPullRequestNote(rootPath: string, pr: string, note: string): void {
	const result = spawnSync('gh', ['pr', 'comment', pr, '--body', note], { cwd: rootPath, encoding: 'utf8' })
	if (result.status !== 0) process.stderr.write(result.stderr || 'gh pr comment failed\n')
}

function renderDigest(report: ReportModel): string {
	const lines = [
		`git-author-churn — ${report.repo}`,
		`Window: ${report.since ?? 'the first commit'} through ${report.until}`,
	]
	if (report.previous === null) lines.push(`Human top author ${formatShare(report.humanConcentration.topAuthorShare)}. No previous period.`)
	else {
		lines.push(
			`Human top author ${formatShare(report.previous.topAuthorShare)} → ${formatShare(report.humanConcentration.topAuthorShare)} (${formatSignedDelta(report.previous.topAuthorShareDelta)}).`
		)
	}
	lines.push('', 'Hottest paths')
	const hottest = report.hotFiles.slice(0, 5)
	if (hottest.length === 0) lines.push('None.')
	for (const row of hottest) {
		lines.push(
			`${row.name}  ${row.motion}  +${formatCount(row.insertions)} / -${formatCount(row.deletions)}  owners to 80% ${row.authorsForEighty}  recent ${row.recentName}`
		)
	}
	lines.push('', 'Ownership changes')
	const changes = report.hotFiles.filter((row) => ownershipChanged(row))
	if (changes.length === 0) lines.push('None.')
	for (const row of changes) lines.push(`${row.name}: recent ${row.recentName}, surviving ${row.survivingOwner}`)
	if (report.missingRepos.length > 0) lines.push('', `Not cloned: ${report.missingRepos.join(', ')}`)
	return `${lines.join('\n')}\n`
}

function ownershipChanged(row: HotPathRow): boolean {
	if (row.survivingOwner === null || row.recentEmail.length === 0) return false
	return row.survivingOwner.toLowerCase().includes(row.recentEmail) === false
}

function formatSignedDelta(value: number): string {
	if (value > 0) return `+${value.toFixed(1)}`
	return value.toFixed(1)
}

function postSlack(webhook: string, text: string): void {
	const result = spawnSync(
		'curl',
		['-sS', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST', '-H', 'content-type: application/json', '--data', JSON.stringify({ text }), webhook],
		{ encoding: 'utf8' }
	)
	if (result.status !== 0 || result.stdout.startsWith('2') === false) {
		process.stderr.write(result.stderr || `Slack webhook returned ${result.stdout || 'an error'}\n`)
	}
}

function sendDigest(address: string, text: string): void {
	const message = `To: ${address}\nSubject: git-author-churn\n\n${text}`
	const result = spawnSync('sendmail', ['-t'], { input: message, encoding: 'utf8' })
	if (result.error !== undefined || result.status !== 0) {
		process.stderr.write(result.stderr || 'sendmail failed\n')
	}
}

function printPrevious(report: ReportModel): void {
	if (report.previous === null) return
	const previous = report.previous
	writeLine('')
	writeLine(`Previous period: ${previous.since} through ${previous.until}`)
	writeLine(
		`Human top author share ${formatShare(previous.topAuthorShare)} → ${formatShare(report.humanConcentration.topAuthorShare)} (${formatSignedDelta(previous.topAuthorShareDelta)}).`
	)
	for (const author of previous.authors) {
		const place = author.rank === null ? 'gone' : `${author.rank}.`
		const prior = author.previousRank === null ? 'new' : `#${author.previousRank}`
		writeLine(
			`${place} ${author.name}  ${formatShare(author.previousChurnShare)} → ${formatShare(author.churnShare)} (${formatSignedDelta(author.delta)}, was ${prior})`
		)
	}
	writeLine('Slices')
	for (const slice of SLICE_KEYS) {
		const row = previous.slices[slice]
		writeLine(
			`  ${SLICE_TITLES[slice]}  ${formatShare(row.previousChurnShare)} → ${formatShare(row.churnShare)} (${formatSignedDelta(row.shareDelta)}), top author ${formatShare(row.previousTopAuthorShare)} → ${formatShare(row.topAuthorShare)} (${formatSignedDelta(row.delta)})`
		)
	}
	writeLine('Directories')
	for (const directory of previous.directories) {
		const place = directory.rank === null ? 'gone' : `${directory.rank}.`
		const prior = directory.previousRank === null ? 'new' : `#${directory.previousRank}`
		writeLine(
			`  ${place} ${directory.name}  ${formatShare(directory.previousChurnShare)} → ${formatShare(directory.churnShare)} (${formatSignedDelta(directory.delta)}, was ${prior})`
		)
	}
}

function printHot(title: string, rows: HotPathRow[]): void {
	writeLine('')
	writeLine(title)
	if (rows.length === 0) {
		writeLine('None.')
		return
	}
	const table = [['Path', 'Motion', 'Insertions', 'Deletions', 'Net', 'Owners to 80%', 'Recent', 'Surviving']]
	for (const row of rows) {
		table.push([
			row.name,
			row.motion,
			formatCount(row.insertions),
			formatCount(row.deletions),
			formatSigned(row.net),
			String(row.authorsForEighty),
			row.recentName,
			row.survivingOwner ?? '',
		])
	}
	writeTable(table, new Set([0, 1, 6, 7]))
}

function printTeams(report: ReportModel): void {
	if (report.teams.length === 0) return
	writeLine('')
	writeLine('Teams')
	const table = [['Team', 'Authors', 'Commits', 'Insertions', 'Deletions', 'Net', 'Churn share', 'App', 'Tests', 'Generated']]
	for (const team of report.teams) {
		table.push([
			team.name,
			formatCount(team.authors),
			formatCount(team.commits),
			formatCount(team.insertions),
			formatCount(team.deletions),
			formatSigned(team.net),
			formatShare(team.churnShare),
			formatShare(team.slices.app),
			formatShare(team.slices.tests),
			formatShare(team.slices.generated),
		])
	}
	writeTable(table, new Set([0]))
}

function markdownPrevious(report: ReportModel): string[] {
	if (report.previous === null) return []
	const previous = report.previous
	const lines = [
		'## Previous period',
		'',
		`${previous.since} through ${previous.until}. Human top author share ${formatShare(previous.topAuthorShare)} → ${formatShare(report.humanConcentration.topAuthorShare)} (${formatSignedDelta(previous.topAuthorShareDelta)}).`,
		'',
	]
	for (const author of previous.authors) {
		const place = author.rank === null ? 'gone' : `#${author.rank}`
		const prior = author.previousRank === null ? 'new' : `#${author.previousRank}`
		lines.push(
			`- ${author.name}: ${place}, ${formatShare(author.previousChurnShare)} → ${formatShare(author.churnShare)} (${formatSignedDelta(author.delta)}, was ${prior})`
		)
	}
	lines.push('')
	for (const slice of SLICE_KEYS) {
		const row = previous.slices[slice]
		lines.push(
			`- ${SLICE_TITLES[slice]}: ${formatShare(row.previousChurnShare)} → ${formatShare(row.churnShare)} (${formatSignedDelta(row.shareDelta)}), top author ${formatShare(row.previousTopAuthorShare)} → ${formatShare(row.topAuthorShare)} (${formatSignedDelta(row.delta)})`
		)
	}
	lines.push('')
	for (const directory of previous.directories) {
		const place = directory.rank === null ? 'gone' : `#${directory.rank}`
		const prior = directory.previousRank === null ? 'new' : `#${directory.previousRank}`
		lines.push(
			`- ${directory.name}: ${place}, ${formatShare(directory.previousChurnShare)} → ${formatShare(directory.churnShare)} (${formatSignedDelta(directory.delta)}, was ${prior})`
		)
	}
	lines.push('')
	return lines
}

function markdownHot(rows: HotPathRow[]): string {
	if (rows.length === 0) return 'None.'
	const lines = ['| Path | Motion | Net | Owners to 80% | Recent | Surviving |', '| --- | --- | ---: | ---: | --- | --- |']
	for (const row of rows) {
		lines.push(
			`| ${escapeMd(row.name)} | ${row.motion} | ${formatSigned(row.net)} | ${row.authorsForEighty} | ${escapeMd(row.recentName)} | ${escapeMd(row.survivingOwner ?? '')} |`
		)
	}
	return lines.join('\n')
}

function markdownTeams(rows: TeamRow[]): string {
	const lines = ['| Team | Authors | Churn share | App | Tests | Generated | Net |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |']
	for (const team of rows) {
		lines.push(
			`| ${escapeMd(team.name)} | ${formatCount(team.authors)} | ${formatShare(team.churnShare)} | ${formatShare(team.slices.app)} | ${formatShare(team.slices.tests)} | ${formatShare(team.slices.generated)} | ${formatSigned(team.net)} |`
		)
	}
	return lines.join('\n')
}

function htmlPrevious(report: ReportModel): string {
	if (report.previous === null) return ''
	const previous = report.previous
	const authors = htmlTable(
		['Rank', 'Author', 'Was', 'Previous share', 'Share', 'Delta'],
		previous.authors.map((author) => ({
			cells: [
				{ text: author.rank === null ? 'gone' : String(author.rank), sort: author.rank ?? 99 },
				{ text: author.name, sort: author.name },
				{ text: author.previousRank === null ? 'new' : `#${author.previousRank}`, sort: author.previousRank ?? 0 },
				{ text: formatShare(author.previousChurnShare), sort: author.previousChurnShare },
				{ text: formatShare(author.churnShare), sort: author.churnShare },
				{ text: formatSignedDelta(author.delta), sort: author.delta },
			],
			search: author.name,
			churnShare: author.churnShare,
		})),
		{ leftColumns: new Set([0, 1, 2]), filters: 'search', searchLabel: 'Author' }
	)
	const slices = htmlTable(
		['Slice', 'Previous share', 'Share', 'Delta', 'Previous top author', 'Top author', 'Top delta'],
		SLICE_KEYS.map((slice) => {
			const row = previous.slices[slice]
			return {
				cells: [
					{ text: SLICE_TITLES[slice], sort: SLICE_TITLES[slice] },
					{ text: formatShare(row.previousChurnShare), sort: row.previousChurnShare },
					{ text: formatShare(row.churnShare), sort: row.churnShare },
					{ text: formatSignedDelta(row.shareDelta), sort: row.shareDelta },
					{ text: formatShare(row.previousTopAuthorShare), sort: row.previousTopAuthorShare },
					{ text: formatShare(row.topAuthorShare), sort: row.topAuthorShare },
					{ text: formatSignedDelta(row.delta), sort: row.delta },
				],
				search: SLICE_TITLES[slice],
				churnShare: row.churnShare,
			}
		}),
		{ leftColumns: new Set([0]), searchLabel: 'Slice' }
	)
	const directories = previous.directories.filter(
		(directory) => directory.churnShare !== 0 || directory.previousChurnShare !== 0
	)
	const directoryTable = htmlTable(
		['Rank', 'Directory', 'Was', 'Previous share', 'Share', 'Delta'],
		directories.map((directory) => ({
			cells: [
				{ text: directory.rank === null ? 'gone' : String(directory.rank), sort: directory.rank ?? 99 },
				{ text: directory.name, sort: directory.name },
				{ text: directory.previousRank === null ? 'new' : `#${directory.previousRank}`, sort: directory.previousRank ?? 0 },
				{ text: formatShare(directory.previousChurnShare), sort: directory.previousChurnShare },
				{ text: formatShare(directory.churnShare), sort: directory.churnShare },
				{ text: formatSignedDelta(directory.delta), sort: directory.delta },
			],
			search: directory.name,
			churnShare: directory.churnShare,
		})),
		{ leftColumns: new Set([0, 1, 2]), filters: 'search', searchLabel: 'Directory' }
	)
	return `<p class="note">${escapeHtml(previous.since)} through ${escapeHtml(previous.until)}. Human top author share ${escapeHtml(formatShare(previous.topAuthorShare))} → ${escapeHtml(formatShare(report.humanConcentration.topAuthorShare))} (${escapeHtml(formatSignedDelta(previous.topAuthorShareDelta))}).</p><h3>Authors</h3>${authors}<h3>Slices</h3>${slices}<h3>Directories</h3>${directoryTable}`
}

function htmlHot(rows: HotPathRow[]): string {
	if (rows.length === 0) return '<p class="empty">None.</p>'
	return htmlTable(
		['Path', 'Motion', 'Insertions', 'Deletions', 'Net', 'To 80%', 'Recent', 'Surviving'],
		rows.map((row) => {
			const owner = survivingLabel(row.survivingOwner)
			return {
				cells: [
					{ text: row.name, sort: row.name },
					{ text: row.motion, sort: row.motion },
					{ text: formatCount(row.insertions), sort: row.insertions },
					{ text: formatCount(row.deletions), sort: row.deletions },
					{ text: formatSigned(row.net), sort: row.net },
					{ text: String(row.authorsForEighty), sort: row.authorsForEighty },
					{ text: row.recentName, sort: row.recentName },
					{ text: owner.text, sort: owner.text, title: owner.title },
				],
				search: `${row.name} ${row.recentName} ${owner.text}`,
				churnShare: row.churnShare,
			}
		}),
		{ leftColumns: new Set([0, 1, 6, 7]), filters: 'search', searchLabel: 'Path' }
	)
}

function survivingLabel(owner: string | null): { text: string; title?: string } {
	if (owner === null || owner.length === 0) return { text: '' }
	const split = owner.lastIndexOf(' <')
	if (split === -1) return { text: owner }
	return { text: owner.slice(0, split), title: owner }
}

function htmlTeams(rows: TeamRow[]): string {
	return htmlTable(
		['Team', 'Authors', 'Commits', 'Insertions', 'Deletions', 'Net', 'Churn share', 'App', 'Tests', 'Generated'],
		rows.map((team) => ({
			cells: [
				{ text: team.name, sort: team.name },
				{ text: formatCount(team.authors), sort: team.authors },
				{ text: formatCount(team.commits), sort: team.commits },
				{ text: formatCount(team.insertions), sort: team.insertions },
				{ text: formatCount(team.deletions), sort: team.deletions },
				{ text: formatSigned(team.net), sort: team.net },
				{ text: formatShare(team.churnShare), sort: team.churnShare },
				{ text: formatShare(team.slices.app), sort: team.slices.app },
				{ text: formatShare(team.slices.tests), sort: team.slices.tests },
				{ text: formatShare(team.slices.generated), sort: team.slices.generated },
			],
			search: team.name,
			churnShare: team.churnShare,
		})),
		{ leftColumns: new Set([0]), filters: 'search', searchLabel: 'Team' }
	)
}
